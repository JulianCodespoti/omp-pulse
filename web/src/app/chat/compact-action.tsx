/** Compacting the open chat: the sheet that asks how, the run itself, and the journal entries that prove one happened. */
import { useCallback, useEffect, useMemo, useState } from "react";

import { optionalCompactStyles, type CompactDraft, type CompactionChoice } from "../../domain/composer-route";
import type { TimelineItem } from "../../domain/timeline";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { OmpCommand } from "../commands/command-registry";
import { showErrorToast, showToast } from "../Notices";
import { LazyMount } from "../ui/LazyMount";
import { retryableLazy as lazy } from "../ui/retryable-lazy";
import type { useCompaction } from "./CompactPill";
import type { OpenChat } from "./open-chat";

// Dynamic on purpose: a static import would put the sheet in the chat's first load (scripts/deploy/verify-perf.mjs).
const LazyCompactSheet = lazy(async () => ({ default: (await import("./CompactSheet")).CompactSheet }));

type Compaction = ReturnType<typeof useCompaction>;

/** Tells `compaction` what the transcript says of it. Returns what a new run is told apart from. */
export function useCompactionJournal(controller: OmpSessionController, compaction: Compaction, timeline: TimelineItem[]) {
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
  return compactionEvidence;
}

export function useCompactAction(
  { store, sessionPath, agentWorking, captureVisit }: OpenChat,
  compaction: Compaction,
  compacting: boolean,
  compactionEvidence: ReturnType<typeof useCompactionJournal>,
  commands: readonly OmpCommand[],
) {
  const [compactPicker, setCompactPicker] = useState<{ draft: CompactDraft; current: () => boolean } | null>(null);
  const activeCompactPicker = compactPicker?.current() ? compactPicker : null;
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
  const sheet = (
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
  );
  return { open: openCompact, run: runCompaction, picking: activeCompactPicker !== null, sheet };
}
