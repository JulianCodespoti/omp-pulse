import { BookOpenIcon, BookmarkIcon, HistoryIcon, PencilLineIcon, RepeatIcon, RotateCcwIcon, SparklesIcon } from "lucide-react";
import { useState, type JSX } from "react";

import { showErrorToast, showToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { Row, RowGroup } from "../ui/Row";
import { BottomSheet, ConfirmSheet } from "../ui/Sheet";
import { useDirector } from "./DirectorScope";
import { useDirectorJobs } from "./jobs";
import { useDirectorMemory } from "./knowledge";

export interface DirectorProfileSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modelLabel?: string;
  onOpenModelPicker: () => void;
}

/** Opened by the pill in Director's header: its jobs, rules and model, and a fresh start. */
export function DirectorProfileSheet({
  open,
  onOpenChange,
  modelLabel,
  onOpenModelPicker,
}: DirectorProfileSheetProps): JSX.Element {
  const director = useDirector();
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);

  const rules = useDirectorMemory(open).data?.rules ?? [];
  const inForce = rules.filter((rule) => rule.state === "active" && !rule.needsCheck).length;
  const suggested = rules.filter((rule) => rule.state === "suggested").length;
  const jobs = useDirectorJobs(open).data?.jobs.filter((job) => job.state === "active").length ?? 0;

  const handleReset = async () => {
    if (!director || resetting) return;
    setResetting(true);
    try {
      await director.resetSession();
      setConfirmReset(false);
      onOpenChange(false);
      showToast("Started fresh", "success");
    } catch (error) {
      showErrorToast(error instanceof Error ? error.message : "Could not reset Director.");
    } finally {
      setResetting(false);
    }
  };

  return (
    <>
      <BottomSheet
        open={open}
        onOpenChange={onOpenChange}
        title="Director"
        testId="director-profile-sheet"
      >
        <div className="director-sheet space-y-4 pb-4 [&_[data-slot=row-group-list]]:rounded-lg [&_[data-slot=row-group-list]]:ring-1 [&_[data-slot=row-group-list]]:ring-inset [&_[data-slot=row-group-list]]:ring-hairline">
          <RowGroup className="[&_[data-slot=row-leading]]:text-primary-text">
            <Row
              leading={<RepeatIcon />}
              title="Jobs"
              trailing={jobs}
              chevron
              data-testid="director-jobs-row"
              onClick={() => {
                onOpenChange(false);
                openWorkspace("jobs");
              }}
            />
            <Row
              leading={<BookOpenIcon />}
              title="Memory"
              chevron
              data-testid="director-library-row"
              onClick={() => {
                onOpenChange(false);
                openWorkspace("library");
              }}
            />
            <Row
              leading={<BookmarkIcon />}
              title="Rules"
              trailing={
                <span className="flex items-center gap-2 tabular-nums">
                  {suggested > 0 ? <span role="img" aria-label={`${suggested} suggested`} className="size-2 rounded-full bg-warning" /> : null}
                  {inForce}
                </span>
              }
              chevron
              data-testid="director-rules-row"
              onClick={() => {
                onOpenChange(false);
                openWorkspace("rules");
              }}
            />
            <Row leading={<HistoryIcon />} title="History" chevron data-testid="director-history-row"
              onClick={() => { onOpenChange(false); openWorkspace("history"); }} />
            <Row leading={<PencilLineIcon />} title="Drafts" chevron data-testid="director-drafts-row"
              onClick={() => { onOpenChange(false); openWorkspace("drafts"); }} />
          </RowGroup>
          <RowGroup>
            <Row
              leading={<SparklesIcon />}
              title="Model"
              trailing={modelLabel || undefined}
              chevron
              data-testid="director-model-row"
              onClick={() => {
                onOpenChange(false);
                onOpenModelPicker();
              }}
            />
            <Row
              leading={<RotateCcwIcon />}
              title="Start fresh"
              data-testid="director-reset-row"
              onClick={() => setConfirmReset(true)}
            />
          </RowGroup>
        </div>
      </BottomSheet>

      <ConfirmSheet
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Start fresh?"
        description="Director keeps its rules. This chat stays in your files."
        confirmLabel={resetting ? "Starting…" : "Start fresh"}
        tone="primary"
        confirmTestId="director-reset-confirm"
        onConfirm={() => void handleReset()}
      />
    </>
  );
}
