"use client";

import { useEffect, useState } from "react";
import type { JSX } from "react";
import { PauseIcon, XIcon } from "lucide-react";

import { useStoreValue } from "@/app/store-hooks";
import { LOOP_STATE_LABEL, loopLimitLabel } from "@/runtime/loop-state";
import type { OmpStoreApi } from "@/runtime/omp-store";

import { Row, RowGroup } from "../ui/Row";
import { BottomSheet } from "../ui/Sheet";
import { ErrorNotice } from "../ui/ErrorNotice";
import { humanizeDaemonError } from "../ui/OwnedBySession";

/**
 * omp's loop mode: what repeats, how long for, and the two ways out. omp has
 * no resume: pausing forgets the prompt and the next message takes its place.
 */
export function LoopSheet({ open, onOpenChange, store, onPause, onEnd }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  store: OmpStoreApi;
  /** Stop the turn; omp pauses the loop with it. */
  onPause: () => Promise<void>;
  onEnd: () => Promise<void>;
}): JSX.Element {
  const loop = useStoreValue(store, (state) => state.loop);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (open) setError(null); }, [open]);
  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try { await action(); } catch (e) { setError(humanizeDaemonError(e)); } finally { setBusy(false); }
  };
  const limit = loop ? loopLimitLabel(loop) : "";
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="Loop" testId="loop-sheet">
      <div className="flex flex-col gap-4">
        {loop ? (
          <>
            <div className="flex flex-col gap-1">
              <p className="text-body font-medium text-foreground">{LOOP_STATE_LABEL[loop.state]}{limit ? ` · ${limit}` : ""}</p>
              {loop.condition ? (
                <p className="text-meta text-muted-foreground [overflow-wrap:anywhere]">
                  Repeats {loop.condition.until ? "until" : "while"} <code className="font-mono">{loop.condition.command}</code> succeeds.
                </p>
              ) : null}
              <p className="text-meta text-muted-foreground">
                {loop.state === "running" ? "omp sends the same message again after each reply." : "Your next message becomes the one that repeats."}
              </p>
            </div>
            <RowGroup inset="sheet">
              {loop.state === "running" ? (
                <Row leading={<PauseIcon aria-hidden />} title="Pause" subtitle="Stops the current turn too" disabled={busy} testId="loop-pause" onClick={() => void run(onPause)} />
              ) : null}
              <Row leading={<XIcon aria-hidden />} title="End loop" subtitle={loop.state === "running" ? "The current turn finishes" : undefined} disabled={busy} testId="loop-end" onClick={() => void run(onEnd)} />
            </RowGroup>
          </>
        ) : <p className="text-body text-muted-foreground">No loop is running.</p>}
        {error ? <ErrorNotice message={error} /> : null}
      </div>
    </BottomSheet>
  );
}
