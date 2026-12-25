import { CircleAlertIcon } from "lucide-react";
import type { JSX, ReactNode } from "react";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface TrackStripProps {
  sessionPath: string | null;
  /** A question waits for an answer. */
  question?: { prompt?: string; onOpen?: () => void } | null;
  /** The compaction row (chat/CompactPill.tsx), when it has something to say. */
  compact?: ReactNode;
}

/**
 * The chat chooses one active action; compaction details are also in Activity.
 */
export function TrackStrip({ sessionPath, question, compact }: TrackStripProps): JSX.Element | null {
  if (!sessionPath || (!question && !compact)) return null;
  return (
    <div
      data-testid="track-strip"
      className="flex shrink-0 flex-col px-3 motion-safe:animate-[fade-in_var(--dur-slow)_var(--ease-panel)]"
    >
      {question ? (
        <button
          type="button"
          data-testid="question-banner"
          className="flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-1 py-2 text-left text-ui active:bg-surface-1"
          onClick={question.onOpen}
        >
          <CircleAlertIcon className="size-4 shrink-0 text-warning" aria-hidden />
          <span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]">{question.prompt || "Question waiting"}</span>
          {/* A pill to look at; the whole row is the button. */}
          <span className={cn(buttonVariants({ size: "sm" }), "-my-1")}>Answer</span>
        </button>
      ) : null}
      {compact}
    </div>
  );
}
