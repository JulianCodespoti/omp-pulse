"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { CoinsIcon, PauseIcon, PlayIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useStoreValue } from "@/app/store-hooks";
import { GOAL_STATUS_LABEL, goalIsOpen, goalTokensLabel } from "@/runtime/goal-state";
import type { OmpSessionController } from "@/runtime/omp-session-controller";

import { Row, RowGroup } from "../ui/Row";
import { BottomSheet } from "../ui/Sheet";
import { ErrorNotice } from "../ui/ErrorNotice";
import { humanizeDaemonError } from "../ui/OwnedBySession";

type GoalOp = "get" | "create" | "resume" | "pause" | "drop";

/**
 * omp's goal mode over its `goal` RPC: set an objective (and an optional token
 * budget) the agent keeps working toward, then pause, resume or drop it. The
 * state shown is the store's, fed by `get_state.goal` and `goal_updated`, so
 * a change the agent makes with its own goal tool shows up here too.
 */
export function GoalSheet({
  open,
  onOpenChange,
  controller,
  seed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  controller: OmpSessionController;
  /** Objective prefilled from a typed `/goal …`. */
  seed: string;
}): JSX.Element {
  const goal = useStoreValue(controller.getStore(), (state) => state.goal);
  const [objective, setObjective] = useState("");
  const [budget, setBudget] = useState("");
  const [busy, setBusy] = useState<GoalOp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const visit = useRef(0);

  const run = async (op: GoalOp, params?: { objective?: string; token_budget?: number }): Promise<boolean> => {
    const current = visit.current;
    setBusy(op);
    setError(null);
    try {
      await controller.runGoal(op, params);
      return true;
    } catch (e) {
      if (current === visit.current) setError(humanizeDaemonError(e));
      return false;
    } finally {
      if (current === visit.current) setBusy(null);
    }
  };

  // Each opening is a fresh visit: reset the form and ask omp for the status,
  // since a goal can change while nobody watched the socket.
  useLayoutEffect(() => {
    visit.current++;
    if (!open) return;
    setObjective(seed);
    setBudget("");
    setError(null);
    void run("get");
    // Once per opening: `run` is a fresh closure every render.
  }, [open]);

  const budgetValue = budget.trim() === "" ? undefined : Number(budget.trim());
  const budgetValid = budgetValue === undefined || (Number.isInteger(budgetValue) && budgetValue > 0);
  const canStart = objective.trim() !== "" && budgetValid && busy === null;
  const start = async () => {
    if (!canStart) return;
    if (await run("create", { objective: objective.trim(), ...(budgetValue !== undefined ? { token_budget: budgetValue } : {}) })) {
      setObjective("");
      setBudget("");
    }
  };

  const active = goalIsOpen(goal) ? goal : null;
  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Goal"
      testId="goal-sheet"
      footer={
        active ? null : (
          // One full-width CTA; the header × already closes the sheet.
          <Button variant="primary" className="w-full" disabled={!canStart} onClick={() => void start()} type="button">
            {busy === "create" ? "Starting…" : "Start"}
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-4">
        {active ? (
          <>
            <div className="flex flex-col gap-1 px-4">
              <p className="text-body text-foreground [overflow-wrap:anywhere]">{active.objective}</p>
              <p className="text-note tabular-nums text-tertiary">
                {GOAL_STATUS_LABEL[active.status]} · {goalTokensLabel(active)}
              </p>
            </div>
            <RowGroup
              footer={active.status === "budget-limited" ? "The token limit is used up. Drop this goal to set a new one." : undefined}
            >
              {active.status === "active" ? (
                <Row leading={<PauseIcon aria-hidden />} title="Pause" disabled={busy !== null} onClick={() => void run("pause")} />
              ) : null}
              {active.status === "paused" ? (
                <Row leading={<PlayIcon aria-hidden />} title="Resume" disabled={busy !== null} onClick={() => void run("resume")} />
              ) : null}
              <Row leading={<XIcon aria-hidden />} title="Drop" disabled={busy !== null} onClick={() => void run("drop")} />
            </RowGroup>
          </>
        ) : (
          <div className="flex flex-col gap-3">
            <Textarea
              value={objective}
              onChange={(e) => setObjective(e.currentTarget.value)}
              placeholder="Keep going until…"
              aria-label="Goal"
              rows={3}
              autoFocus
            />
            <RowGroup>
              <Row
                leading={<CoinsIcon aria-hidden />}
                title={<label htmlFor="goal-token-limit">Token limit</label>}
                trailing={
                  <Input
                    id="goal-token-limit"
                    value={budget}
                    onChange={(e) => setBudget(e.currentTarget.value.replace(/[^\d]/g, ""))}
                    placeholder="None"
                    aria-label="Token limit"
                    inputMode="numeric"
                    enterKeyHint="done"
                    className="-my-2.5 h-11 w-28 rounded-none border-0 bg-transparent p-0 text-right tabular-nums"
                  />
                }
              />
            </RowGroup>
          </div>
        )}
        {error ? <ErrorNotice message={error} /> : null}
      </div>
    </BottomSheet>
  );
}
