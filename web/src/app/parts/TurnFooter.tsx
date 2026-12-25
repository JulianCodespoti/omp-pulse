"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { buttonVariants } from "@/components/ui/button";
import { showToast } from "@/app/Notices";
import { useAppearance } from "@/platform/appearance";
import { haptic } from "@/platform/haptic";
import { clockTime } from "@/app/clock-time";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./Bubble";
import { CopyFeedbackIcon } from "./CopyFeedbackIcon";
import { ShimmerText } from "./ShimmerText";
import { stallNotice } from "../chat/stall-notice";

import { NOTABLE_TOOL_MS, spokenDuration, useNow } from "./duration";

function FooterCopy({ onCopy }: { onCopy: () => unknown }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  return (
    // Native button semantics are sufficient. Do not mount a polymorphic
    // trigger with focus-management hooks for every saved reply.
    <button
      type="button"
      aria-label={copied ? "Copied" : "Copy reply"}
      data-testid="turn-copy"
      className={cn(
        buttonVariants({ variant: "ghost", size: "icon-sm" }),
        "text-tertiary transition-transform duration-[var(--dur-fast)] active:scale-[0.92] motion-reduce:transition-none",
      )}
      onClick={async () => {
        const result = await onCopy();
        if (result === false) {
          showToast("Couldn't copy. Try again or select the text.", "warn");
          return;
        }
        setCopied(true);
        haptic("success");
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => { timer.current = null; setCopied(false); }, 1200);
      }}
    >
      <CopyFeedbackIcon copied={copied} />
    </button>
  );
}

/**
 * The one home of "working" for an assistant turn, and its quiet end.
 *
 * Live: what the agent is doing now, and for how long once that is worth a
 * figure. Nothing while its words arrive, until they stop for too long.
 * Done: Copy and the ⋯ menu. How long the work took is the work group's to
 * say, and a failed turn's error the Notice's above.
 */
export function TurnFooter({
  running,
  startedAt,
  endedAt,
  currentStep,
  stopped,
  onCopy,
  menu,
  action,
  activityAt,
  quiet = false,
}: {
  running: boolean;
  startedAt?: number;
  /** When the turn ended; a chat in bubbles shows the time under each reply. */
  endedAt?: number;
  currentStep?: string;
  stopped?: boolean;
  /** Return false when the copy failed; the footer then explains instead of confirming. */
  onCopy?: () => unknown;
  menu?: ReactNode;
  /** A live-only text action beside the step (e.g. cancelling a retry wait). */
  action?: { label: string; onClick: () => void };
  /** Live: when the turn last showed any sign of life; a long silence escalates the step line. */
  activityAt?: () => number;
  /** Live: the reply is being written above. The line keeps its place and says nothing. */
  quiet?: boolean;
}) {
  const now = useNow(running && (startedAt !== undefined || activityAt !== undefined));
  const bubbles = useAppearance().messageStyle === "bubbles";
  if (running) {
    // `now` can predate the last activity between ticks; a negative idle is no stall.
    const stall = activityAt ? stallNotice(now - activityAt()) : null;
    const stepText = stall ?? (quiet ? null : currentStep || "Working…");
    const elapsed = stepText && startedAt !== undefined && now - startedAt >= NOTABLE_TOOL_MS ? spokenDuration(now - startedAt) : null;
    return (
      <div className="flex min-h-8 min-w-0 items-center gap-1.5 text-ui text-muted-foreground" data-testid="turn-footer" data-state="running">
        {stepText && bubbles ? (
          // A chat partner typing: ChatGPT's dot in a bubble.
          <>
            <AgentAvatar />
            <span aria-hidden data-testid="typing-bubble" className="flex h-8 shrink-0 items-center rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-tl-md bg-surface-2 px-3">
              {/* ChatGPT's LoadingDot: 8px, foreground, breathing 1 ↔ 1.25 every 0.625s. */}
              <span data-testid="loading-dot" className="block size-2 rounded-full bg-foreground animate-[loading-dot_625ms_ease-in-out_infinite_alternate] motion-reduce:animate-none" />
            </span>
          </>
        ) : null}
        {/* ChatGPT's RotatingShimmerText: each new step crossfades in over 0.18s and shimmers. */}
        {stepText ? (
          <span key={stepText} className="min-w-0 truncate animate-[status-in_180ms_ease-in-out] motion-reduce:animate-none" aria-live="off">
            <ShimmerText>{stepText}</ShimmerText>
          </span>
        ) : null}
        {elapsed ? <span aria-hidden data-testid="turn-elapsed" className="shrink-0 text-meta tabular-nums text-tertiary">· {elapsed}</span> : null}
        {action ? (
          <button
            type="button"
            onClick={action.onClick}
            className="relative ml-auto shrink-0 rounded-sm px-1 font-medium text-primary-text outline-none after:absolute after:-inset-x-2 after:-inset-y-3 after:content-[''] active:opacity-85 focus-visible:ring-2 focus-visible:ring-ring"
          >
            {action.label}
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <div className={cn("-ml-2 flex min-h-8 min-w-0 items-center gap-1 text-meta text-muted-foreground", bubbles && "ml-6")} data-testid="turn-footer" data-state={stopped ? "stopped" : "done"}>
      {bubbles && endedAt !== undefined ? (
        <span className="shrink-0 pl-2 tabular-nums" data-testid="turn-time">{clockTime(endedAt)}</span>
      ) : null}
      {/* A work group above may say how long the work took, not that this reply was cut off. */}
      {stopped ? <span className="shrink-0 pl-2 pr-1">Stopped</span> : null}
      {onCopy ? <FooterCopy onCopy={onCopy} /> : null}
      {menu}
    </div>
  );
}
