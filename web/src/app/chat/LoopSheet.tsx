"use client";

import { useEffect, useState } from "react";
import type { JSX } from "react";
import { PauseIcon, RepeatIcon, XIcon } from "lucide-react";

import { useStoreValue } from "@/app/store-hooks";
import { LOOP_STATE_LABEL, loopLimitLabel } from "@/runtime/loop-state";
import type { OmpStoreApi } from "@/runtime/omp-store";

import { EmptyState } from "../ui/EmptyState";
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
            <div className="flex flex-col gap-1 px-4">
              <p className="text-row text-foreground">{LOOP_STATE_LABEL[loop.state]}{limit ? ` · ${limit}` : ""}</p>
              {loop.condition ? (
                <p className="text-note text-tertiary [overflow-wrap:anywhere]">
                  {loop.condition.until ? "Until" : "While"} <code className="font-mono">{loop.condition.command}</code> succeeds
                </p>
              ) : null}
              {loop.state === "running" ? null : <p className="text-note text-tertiary">Your next message is the one that repeats</p>}
            </div>
            <RowGroup>
              {loop.state === "running" ? (
                <Row leading={<PauseIcon aria-hidden />} title="Pause" disabled={busy} testId="loop-pause" onClick={() => void run(onPause)} />
              ) : null}
              <Row leading={<XIcon aria-hidden />} title="End loop" disabled={busy} testId="loop-end" onClick={() => void run(onEnd)} />
            </RowGroup>
          </>
        ) : <EmptyState icon={<RepeatIcon />} title="No loop" />}
        {error ? <ErrorNotice message={error} /> : null}
      </div>
    </BottomSheet>
  );
}
