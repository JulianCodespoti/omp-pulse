import { CirclePauseIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import type { OmpInterruption } from "@/domain/protocol";
import { interruptionText } from "@/app/session-format";
import { IconAction } from "@/app/ui/IconAction";

/**
 * A turn the app (or the agent) was cut off in the middle of. Says so once,
 * calmly, above the composer, and offers to pick it up. Continue sends the
 * word "Continue" only when tapped; nothing is ever resent on its own.
 * Dismiss forgets the notice for this turn. A calm row like the others above
 * the composer: no card, Continue as a pill at its end.
 */
export function InterruptedBanner({
  interruption,
  canSend,
  onContinue,
  onDismiss,
}: {
  interruption: OmpInterruption;
  /** False on a read-only device or while the session cannot take a prompt. */
  canSend: boolean;
  onContinue: () => Promise<void> | void;
  onDismiss: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<void> | void) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-testid="interrupted-banner"
      role="status"
      className="mb-1 flex min-h-11 items-center gap-2 px-4"
    >
      <CirclePauseIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <p className="min-w-0 flex-1 py-2.5 text-meta text-muted-foreground">{interruptionText(interruption)}</p>
      {canSend ? (
        <Button type="button" size="sm" data-testid="interrupted-continue" disabled={busy} onClick={() => void run(onContinue)}>
          <PlayIcon aria-hidden strokeWidth={1.75} />
          Continue
        </Button>
      ) : null}
      <IconAction Icon={XIcon} label="Dismiss" data-testid="interrupted-dismiss" disabled={busy} onClick={() => void run(onDismiss)} />
    </div>
  );
}
