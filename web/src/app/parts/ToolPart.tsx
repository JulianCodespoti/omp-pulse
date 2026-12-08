"use client";

import { useMemo, useState } from "react";

import { landedEdits } from "@/domain/messages";
import type { ToolUiPart } from "./tools/describe";
import { WorkToolStepRow } from "./WorkFold";
import { toolAccessOf, workCategoryOf, type WorkToolStep } from "./work-fold";

/**
 * One standalone tool call in the transcript: renders Tern's 1-line row and
 * expands its full detail inline beneath itself on tap.
 */
export function ToolPart({
  part,
  sessionPath,
  live,
  resultUnknown = false,
  showImages = true,
  routineFailure = false,
  shimmer = true,
}: {
  part: ToolUiPart;
  sessionPath?: string | null;
  /** Whether this call's turn is still in flight. */
  live: boolean;
  /** A passive transcript has no authoritative live/ended state for missing results. */
  resultUnknown?: boolean;
  /** Runs hoist photos once into the chat flow, outside the rows. */
  showImages?: boolean;
  /** A failure the agent went on past: shown, but not in danger colour. */
  routineFailure?: boolean;
  /** Off inside a work fold, whose live header is the one shimmering voice. */
  shimmer?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const step = useMemo<WorkToolStep>(() => {
    const landed = landedEdits(part);
    let added = 0;
    let removed = 0;
    for (const edit of landed) {
      added += edit.added;
      removed += edit.removed;
    }
    return {
      kind: "tool",
      key: part.callId,
      part,
      messageId: "",
      category: workCategoryOf(part),
      access: toolAccessOf(part),
      diffStat: added > 0 || removed > 0 ? { added, removed } : null,
      tookMs:
        part.startedAt !== undefined && part.endedAt !== undefined && part.endedAt > part.startedAt
          ? part.endedAt - part.startedAt
          : undefined,
    };
  }, [part]);

  return (
    <div className="flex min-w-0 flex-col" data-testid="tool-part">
      <WorkToolStepRow
        step={step}
        open={open}
        onToggle={() => setOpen((v) => !v)}
        live={live}
        isNow={live && part.state === "running"}
        sessionPath={sessionPath}
        resultUnknown={resultUnknown}
        showImages={showImages}
        routineFailure={routineFailure}
        shimmer={shimmer}
      />
    </div>
  );
}
