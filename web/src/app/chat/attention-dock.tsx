/** The rows on the composer: what needs the reader, and what goes on behind the chat. One of them has the attention slot at a time. */
import { useEffect, useState } from "react";
import { GitBranchIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

import { selectBackgroundWork } from "../../runtime/omp-store";
import { openWorkspace } from "../nav/panels";
import { sessionTitle } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { StatusDot } from "../ui/Status";
import { ActiveAgentsPill, type ComposerSubagentTarget } from "./ActiveAgentsPill";
import { OpenInbox } from "./ChatOpening";
import { CompactPill, type useCompaction } from "./CompactPill";
import type { OpenChat } from "./open-chat";
import type { Questions } from "./questions";
import type { RunControls } from "./run-controls";
import { useRunningAgents } from "./session-tracking";
import { TrackStrip } from "./TrackStrip";
import type { TurnStop } from "./turn-stop";

/** One function for good: ActiveAgentsPill is memoised. */
export const openAgentsTab = (): void => openWorkspace("agents");

/** @param readerAway away from the end of the transcript: what arrives there is not read yet */
export function useAttentionDock(
  { controller, store, sessionPath, summary, agentWorking, isOpening, bottomDropped }: OpenChat,
  { hasNativeRequest, filePendingAsk, laptopAsk, openQuestionSheet, elsewhereAsk, answerElsewhere, dismissElsewhere }: Questions,
  { interruption, runOwner, banner }: RunControls,
  { stopping, stopTurn }: TurnStop,
  compaction: ReturnType<typeof useCompaction>,
  extensionQuestion: string | null,
  readerAway: boolean,
  selectTarget: (agent: ComposerSubagentTarget | null) => void,
  openCompact: () => void,
) {
  const hasExtensionDialog = extensionQuestion !== null;
  const backgroundWork = useStoreValue(store, selectBackgroundWork);
  const agents = useRunningAgents(store, sessionPath);
  const [dismissedBackgroundWork, setDismissedBackgroundWork] = useState<string | null>(null);
  useEffect(() => {
    if (agentWorking || !backgroundWork) setDismissedBackgroundWork(null);
  }, [agentWorking, backgroundWork, sessionPath]);
  const localDecision = laptopAsk || hasExtensionDialog || !!summary?.sessionState?.pendingApproval;
  // The dock has one attention slot. Notification history and passive status
  // belong in Activity; never let them compete with a live decision.
  const showInterruption = !!interruption && !agentWorking && !localDecision;
  const showAgents = !localDecision && !showInterruption && (agents.working > 0 || agents.needsYou > 0);
  const showElsewhereAsk = elsewhereAsk && !localDecision && !showInterruption && !showAgents && !compaction.phase;
  const showBackground = !showAgents && !showInterruption && !agentWorking && !elsewhereAsk
    && !localDecision && !compaction.phase && backgroundWork && dismissedBackgroundWork !== `${sessionPath ?? ""}:${backgroundWork}`;
  const dockBusy = !!(localDecision || showInterruption || showAgents || showElsewhereAsk || showBackground || compaction.phase);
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
  const rows = (
    <>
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
      {showInterruption ? banner : null}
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
      {elsewhereAsk && showElsewhereAsk ? (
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
            onClick={answerElsewhere}
          >
            Answer
          </Button>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={dismissElsewhere}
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
                if (!hasExtensionDialog) openQuestionSheet();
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
    </>
  );
  return {
    rows,
    /** The slot is taken, so the chat's Activity keeps quiet. */
    taken: dockBusy || linkedChat !== null,
    /** Nothing waits for the reader or runs behind the chat: a reply may be suggested. */
    clear: !interruption && !hasNativeRequest && !filePendingAsk && !compaction.phase && !localDecision && !backgroundWork,
  };
}
