import type { JSX } from "react";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { useNeedsYouElsewhere, useWorkingElsewhere } from "../nav/needs-you";

/**
 * Live fleet indicator on a ≡ button: an amber count badge while OTHER chats
 * wait on you, or a quiet blue pulse dot when other agents are running. Lives
 * inside the (relative) button; `aria-describedby` points at `hintId`.
 */
export function NeedsYouDot({ controller, currentPath, hintId }: { controller: OmpSessionController; currentPath: string | null; hintId: string }): JSX.Element | null {
  const needsCount = useNeedsYouElsewhere(controller, currentPath);
  const workingCount = useWorkingElsewhere(controller, currentPath);
  if (needsCount > 0) {
    return (
      <>
        <span
          aria-hidden
          data-testid="needs-you-dot"
          className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-dot-warning px-1 text-[0.6875rem] font-semibold leading-none tabular-nums text-warning-foreground ring-2 ring-surface-2"
        >
          {needsCount > 9 ? "9+" : needsCount}
        </span>
        <span id={hintId} className="sr-only">
          {needsCount === 1 ? "Another chat needs you" : `${needsCount} other chats need you`}
        </span>
      </>
    );
  }
  if (workingCount > 0) {
    return (
      <>
        <span
          aria-hidden
          data-testid="working-elsewhere-dot"
          className="absolute right-2 top-2 size-2.5 rounded-full bg-dot-running ring-2 ring-surface-2"
        />
        <span id={hintId} className="sr-only">
          {workingCount === 1 ? "Another agent is working" : `${workingCount} other agents are working`}
        </span>
      </>
    );
  }
  return null;
}
