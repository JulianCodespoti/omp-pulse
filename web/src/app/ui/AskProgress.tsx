import type { JSX } from "react";

import { cn } from "@/lib/utils";

export interface AskProgressStep {
  /** Spoken name of the step, e.g. "Question 2" or "Review". */
  label: string;
  /** The step has what it needs; drawn as a filled segment. */
  done: boolean;
}

export interface AskProgressProps {
  steps: readonly AskProgressStep[];
  /** Zero-based index of the step on screen. */
  current: number;
  /**
   * Jump to a step. Omit when steps cannot be revisited (questions the agent
   * asks one after another): the bar is then a plain progress indicator.
   */
  onSelect?: (index: number) => void;
  disabled?: boolean;
  className?: string;
}

function segmentClass(done: boolean, active: boolean): string {
  return cn(
    "block h-1 w-full rounded-full transition-colors motion-reduce:transition-none",
    active ? "bg-primary" : done ? "bg-primary/45" : "bg-surface-3",
  );
}

/**
 * One segment per step: the step on screen is solid, finished steps are
 * tinted, the rest are empty. With `onSelect` each segment is a button whose
 * hit area is 44px tall around the 4px bar.
 */
export function AskProgress({ steps, current, onSelect, disabled = false, className }: AskProgressProps): JSX.Element {
  const label = steps[current]?.label ?? "";
  if (!onSelect) {
    return (
      <div
        role="progressbar"
        aria-label="Question progress"
        aria-valuemin={1}
        aria-valuemax={steps.length}
        aria-valuenow={current + 1}
        aria-valuetext={label}
        data-testid="ask-progress"
        className={cn("flex gap-1.5 px-4 py-3", className)}
      >
        {steps.map((step, index) => (
          <span key={index} className={segmentClass(step.done || index < current, index === current)} />
        ))}
      </div>
    );
  }
  return (
    <div role="group" aria-label="Question progress" data-testid="ask-progress" className={cn("flex gap-1.5 px-4", className)}>
      {steps.map((step, index) => (
        <button
          key={index}
          type="button"
          disabled={disabled}
          aria-current={index === current ? "step" : undefined}
          aria-label={`${step.label}${step.done ? ", answered" : ""}`}
          data-testid="ask-progress-step"
          onClick={() => onSelect(index)}
          className="pressable flex h-11 min-w-0 flex-1 items-center outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60 rounded-md"
        >
          <span className={segmentClass(step.done, index === current)} />
        </button>
      ))}
    </div>
  );
}
