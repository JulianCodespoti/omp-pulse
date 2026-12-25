/**
 * The transcript's rows with their headings, folds and footers, and what stands below them at the live end.
 *
 * A hook, not a component: an unchanged list has to be the same array to React, which then passes over a long chat's rows
 * without looking at them.
 */
import { Fragment, memo, useCallback, useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import { MoreHorizontalIcon } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useAppearance } from "@/platform/appearance";

import { provisionalTextFromPartial, slotOf, type UiMessage } from "../../domain/messages";
import { modelFallbackMarker, type ModelFallback } from "../../domain/model-fallback";
import { turnTokenRate } from "../../domain/token-rate";
import { classifyTurnError } from "../../domain/turn-errors";
import { copyText } from "../../platform/clipboard";
import { EditSummary } from "../parts/EditSummary";
import type { useMessageActions } from "../parts/MessageActions";
import { TurnError } from "../parts/MessageParts";
import { AGENT_THREAD } from "../parts/prose";
import { scaledGap, transcriptGap, TURN_FOOTER_GAP } from "../parts/spacing";
import { TranscriptMarkers } from "../parts/TranscriptMarkers";
import { TurnFooter } from "../parts/TurnFooter";
import { TurnModel } from "../parts/TurnModel";
import { RefusalNote, RetryNotice } from "../parts/TurnNotices";
import { TurnWorkFold, WorkFold } from "../parts/WorkFold";
import { useArrivingRows } from "./arriving-rows";
import type { ChatTimeline } from "./chat-timeline";
import { LiveWorkFold, StreamingRun, ThinkingLine, TranscriptMessage } from "./LiveRows";
import type { OpenChat } from "./open-chat";
import { PartialLine } from "./PartialLine";
import type { PendingSends } from "./pending-sends";
import type { Questions } from "./questions";
import type { TimelineItem } from "../../domain/timeline";
import { groupNotes } from "./note-groups";
import { foldedUntil, type useStepFolds } from "./step-folds";
import { FoldedSteps, foldTurnWork, SenderLine, summarizeTurns, turnHeads, useLiveWhileSheetOpen, type TurnSummary, type WorkItem } from "./TranscriptRows";
import type { TurnRedo } from "./turn-redo";
import type { TurnRetry } from "./turn-retry";
import { UnderReply } from "./UnderReply";
import type { LiveTurn } from "./TurnStatus";

// Keep the menu and copy callbacks behind the memo boundary. Otherwise a
// sheet opening or a composer resize rebuilds every reply's action strip.
/** The saved entries a row was made of. */
const entryIds = (item: TimelineItem): string[] =>
  (item.kind === "run" ? item.messages : item.kind === "message" ? [item.message] : []).flatMap(({ sourceEntryId }) => sourceEntryId ?? []);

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

export function useTranscriptRows(
  {
    controller, store, sessionPath, messages, sendAllowed, agentWorking, historyCursor, isOpening,
    streamingPresent, streamingVisible, streamingTool, partialText, prose, openingThought,
  }: OpenChat,
  { timeline, lastAssistantId, toRead, latestThoughtId, plainRows }: ChatTimeline,
  { folds: stepFolds, toggle: toggleFold }: ReturnType<typeof useStepFolds>,
  { userRowStatus, localEntries, pending }: PendingSends,
  { filePendingAsk, openQuestionSheet, refreshQuestions }: Questions,
  { failedTurn, retryPrompt, handleRetry, autoRetry, cancelRetry }: TurnRetry,
  { redoPlan, tryAgain, tryWithAnotherModel }: TurnRedo,
  { bind: bindMessage, open: openReply, edit: editMessage }: ReturnType<typeof useMessageActions>,
  handleOpenTranscriptPath: (path: string) => void,
  liveTurn: LiveTurn | null,
  /** The newest turn is still being written. */
  liveEdge: boolean,
  childDied: boolean,
  /** A spending cap stopped the turn. The chat says so at its top, not beside the prompt. */
  capped: boolean,
  fallback: ModelFallback | null | undefined,
) {
  const arrivingIds = useArrivingRows(messages, sessionPath);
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

  // The live run at the transcript tail hosts the step being written; any
  // other position (a marker or a queued prompt below it) keeps them apart.
  const tailItem = timeline.at(-1);
  const liveRunKey = liveEdge && tailItem?.kind === "run" && tailItem.messages.at(-1)?.id === lastAssistantId ? tailItem.key : null;
  // The first thought belongs to the very same slot as the text that may
  // follow it. Mount it there straight away, not under a separate tail host.
  const liveProse = prose ?? (liveRunKey ? null : openingThought);

  // The newest turn's footer is live while anything about it is reported in
  // flight: a running turn, a file-growth tail, a retry wait, a compaction.
  // Uncertain state (offline, a dead child) is never reported as working.
  const tailLive = !childDied && liveTurn !== null;
  // A streamed reply can contain prose followed by a tool. That step already
  // has its own work fold even before the timeline sees a committed run.
  const liveWorkShown = liveRunKey !== null || streamingTool;
  const turnSummaries = useMemo(() => summarizeTurns(timeline), [timeline]);
  const bubbles = useAppearance().messageStyle === "bubbles";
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
        stepFolds.hidden,
      );
      previousFoldRef.current = next;
      return next;
    },
    [timeline, turnSummaries, foldLive, filePendingAsk, stepFolds.hidden],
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
  // Native events can precede their journal receipt. Keep their reason visible
  // until that exact durable entry is painted, without guessing an event identity.
  const fallbackNotice = fallback && !timeline.some(item => item.kind === "marker" && item.key === `marker:fallback:${fallback.entryId}`)
    ? { kind: "marker" as const, ...modelFallbackMarker(fallback, "live-model-fallback", fallback.at ?? 0) }
    : null;
  // After a tree move everything read so far can belong to the turns left behind: there is a conversation above.
  const chatEmpty = historyCursor === null && timeline.length === 0 && !fallbackNotice && messages.length === 0 && pending.length === 0 && !streamingPresent && !isOpening;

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
          tokensPerSecond={settled && summary.reply && toRead.has(summary.reply.id) ? turnTokenRate(messages) : null}
        />
      );
    };

    const rows: ReactNode[] = [];
    const { notes, joined } = groupNotes(timeline, stepFolds);
    timeline.forEach((item, index) => {
      const gap = { marginTop: scaledGap(transcriptGap(index > 0 ? timeline[index - 1]! : null, item)) };
      // A turn with many narrated steps keeps its newest and folds the rest behind one line.
      const fold = stepFolds.starts.get(index);
      // Beside the rows, also when they are shown: inside the first of them it was another line once tapped, and the one under
      // the thumb was gone.
      if (fold) {
        const last = foldedUntil(stepFolds, index);
        // Which entries the line stands for: they are what is on the screen where it is (viewport-report.ts).
        rows.push(
          <div key={`fold:${fold.key}`} data-folded-from={last === null ? undefined : entryIds(item)[0]} data-folded-to={last === null ? undefined : entryIds(timeline[last]!).at(-1)} style={gap}>
            <FoldedSteps fold={fold} onToggle={toggleFold} />
          </div>,
        );
      }
      if (stepFolds.hidden.has(index)) return;
      const summaryForTurn = turnSummaries.get(index);
      const settled = !(index === tailTurnIndex && tailUnsettled);
      const footer = summaryForTurn && !(tailLive && index === tailTurnIndex) ? (
        <div key="footer" style={{ marginTop: scaledGap(TURN_FOOTER_GAP) }}>
          <UnderReply session={sessionPath} summary={summaryForTurn} settled={settled} hasEarlier={historyCursor !== null}
            className={bubbles ? AGENT_THREAD : undefined} onOpen={handleOpenTranscriptPath}>
            {renderFooter(summaryForTurn, settled, workedTurns.has(index))}
          </UnderReply>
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
      const row = joined.has(index) ? null : item.kind === "message" ? (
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
            finalReply={toRead.has(item.message.id)}
            latestThought={item.message.id === latestThoughtId}
            hideWork={workHidden.has(index)}
            notes={notes.get(index)}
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
            const errored = !capped ? userRowStatus.get(item.message.id)?.errored : null;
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
            onCancel={cancelRetry}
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
    liveEdge, lastAssistantId, toRead, failedTurn, handleRetry, sendAllowed, capped,
    retryPrompt, liveRunKey, store, filePendingAsk, openQuestionSheet, refreshQuestions, renderRun,
    autoRetry, cancelRetry, redoPlan, openReply, editMessage, tryAgain, tryWithAnotherModel, messages,
  ]);
  const tail = (
    <>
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
          <ThinkingLine label="Opening chat…" />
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
  );
  return { savedRows, tail, chatEmpty, plainRows: liveEdge || provisional || pending.length ? 0 : plainRows };
}
