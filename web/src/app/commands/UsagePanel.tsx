"use client";

import { useState, type JSX } from "react";

import { formatTokens, MeterBlock } from "@/app/ui/ContextMeter";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup } from "@/app/ui/Row";
import { SheetError } from "@/app/ui/Sheet";
import type { FormatResult, FormattedSection } from "./format-result";
import { providerLabel } from "@/app/sessions/ModelPicker";
import { amountText, limitTitle, plansByProvider, timeLeft, type Plan, type PlanLimit, type PlanLimitsState } from "@/domain/plan-limits";

/** One limit as a labelled meter: what it is, how full, and when it starts again. */
function LimitMeter({ provider, limit, now }: { provider: string; limit: PlanLimit; now: number }): JSX.Element {
  const rounded = Math.round(limit.percent);
  const title = limitTitle(limit);
  const left = limit.endsAt === undefined ? null : timeLeft(limit.endsAt, now);
  return (
    <MeterBlock
      label={title}
      valueText={`${rounded}%`}
      detail={left ? `${limit.expires ? "Expires" : "Resets"} in ${left}` : undefined}
      secondary={limit.amount || limit.notes.length ? (
        <div className="flex flex-col gap-1">
          {limit.amount ? <span className="tabular-nums">{amountText(limit.amount)}</span> : null}
          {limit.notes.map((note) => <p key={note}>{note}</p>)}
        </div>
      ) : undefined}
      percent={limit.percent}
      ariaLabel={`${provider} ${title}: ${rounded}% used`}
      testId="usage-limit"
      className="px-4 py-3"
    />
  );
}

function savedResetsText({ count, expiresAt }: NonNullable<Plan["savedResets"]>, now: number): string {
  const left = expiresAt ? timeLeft(Date.parse(expiresAt), now) : null;
  return `${count} saved ${count === 1 ? "reset" : "resets"}${left ? `, ${count === 1 ? "expires" : "the first expires"} in ${left}` : ""}. Use ${count === 1 ? "it" : "one"} with /usage reset in omp.`;
}

/** The shape of two meters while omp is asked for the limits. */
function LimitsSkeleton(): JSX.Element {
  return (
    <RowGroup title="Plan limits" testId="usage-limits-loading">
      <div role="status" aria-busy="true" className="divide-y divide-hairline">
        <span className="sr-only">Checking provider limits…</span>
        {[0, 1].map((i) => (
          <div key={i} aria-hidden className="flex flex-col gap-2.5 px-4 py-3.5">
            <div className="flex items-center justify-between gap-3">
              <span className="h-3.5 w-2/5 rounded-sm bg-surface-2" />
              <span className="h-3 w-1/5 rounded-sm bg-surface-2" />
            </div>
            <span className="h-1 w-full rounded-full bg-surface-2" />
          </div>
        ))}
      </div>
    </RowGroup>
  );
}

function Limits({ limits, onRetry }: { limits: PlanLimitsState; onRetry?: () => void }): JSX.Element | null {
  const [now] = useState(Date.now);
  if (limits === "loading") return <LimitsSkeleton />;
  if ("error" in limits) {
    const recovery = errorRecoveryAction(limits.recoveryError ?? limits.error);
    return (
      <RowGroup title="Plan limits" testId="usage-limits-error">
        <div className="px-4 py-1">
          <SheetError message={humanizeDaemonError(limits.error)} onRetry={onRetry} />
        </div>
        {recovery ? <Row title={recovery.label} onClick={recovery.onClick} /> : null}
      </RowGroup>
    );
  }
  if (limits.plans.length === 0) {
    return (
      <RowGroup title="Plan limits" testId="usage-limits">
        <Row title="No plan limits reported" />
      </RowGroup>
    );
  }
  return (
    <div data-testid="usage-limits" className="space-y-5">
      {plansByProvider(limits.plans).map(([provider, plans]) => (
        <RowGroup key={provider} title={providerLabel(provider)}>
          {plans.map((plan, index) => (
            <div key={plan.account ?? index} role="group" aria-label={plan.account ?? providerLabel(provider)} className="flex min-w-0 flex-col">
              {plan.account ? (
                <div className="truncate px-4 pt-2 text-meta text-tertiary">{plan.account}</div>
              ) : null}
              <div className="divide-y divide-hairline">
                {plan.limits.map((limit, at) => <LimitMeter key={at} provider={providerLabel(provider)} limit={limit} now={now} />)}
                {plan.savedResets || plan.notes.length ? (
                  <div className="space-y-1 px-4 py-2.5 text-meta text-tertiary">
                    {plan.savedResets ? <p data-testid="usage-saved-resets">{savedResetsText(plan.savedResets, now)}</p> : null}
                    {plan.notes.map((note) => <p key={note}>{note}</p>)}
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </RowGroup>
      ))}
    </div>
  );
}

/**
 * The Usage surface: this chat first (context fill and one cost), then plan
 * limits per provider, then the token and message counts.
 */
export function UsagePanel({
  formatted,
  limits,
  provenance,
  onRetryLimits,
}: {
  formatted: FormatResult;
  limits?: PlanLimitsState;
  provenance?: "live" | "derived";
  onRetryLimits?: () => void;
}): JSX.Element {
  const progress = formatted.progress;
  const cost = formatted.usage?.cost;
  const aiCredits = formatted.usage?.aiCredits;
  const groups: FormattedSection[] = formatted.usage?.groups ?? (formatted.rows.length ? [{ title: "Details", rows: formatted.rows }] : []);
  const footer =
    provenance === "derived"
      ? "Only the messages loaded on this device"
      : "Since the last compaction or branch";

  const contextUsed = progress && progress.max > 0 ? formatTokens(progress.used) : "";
  const contextTotal = progress && progress.max > 0 ? formatTokens(progress.max) : "";
  const contextRounded = progress ? Math.round(Math.min(100, Math.max(0, progress.percent))) : 0;
  const contextDetail = contextUsed && contextTotal
    ? `${contextUsed} / ${contextTotal} · ${contextRounded}%`
    : `${contextRounded}%`;

  return (
    <div className="space-y-6">
      {progress || cost ? (
        <RowGroup title="This chat" testId="usage-summary">
          {progress ? (
            <MeterBlock
              label="Context"
              detail={contextDetail}
              percent={progress.percent}
              ariaLabel={`Context ${contextRounded}% used`}
              testId="usage-context"
              className="px-4 py-3"
              secondary={
                progress.tint === "red"
                  ? "Almost full. It may be compacted soon."
                  : undefined
              }
            />
          ) : null}
          {cost ? (
            <Row
              title="Cost"
              subtitle={cost.scope || undefined}
              trailing={cost.value}
              testId="usage-cost"
            />
          ) : null}
          {aiCredits ? (
            <Row
              title="AI credits"
              subtitle={aiCredits.scope}
              trailing={aiCredits.value}
              testId="usage-ai-credits"
            />
          ) : null}
        </RowGroup>
      ) : null}

      {limits ? <Limits limits={limits} onRetry={onRetryLimits} /> : null}

      {groups.length > 0 ? (
        <div className="space-y-5" data-testid="usage-details">
          {groups.map((group, index) => (
            <RowGroup key={group.title} title={group.title} footer={index === groups.length - 1 ? footer : undefined}>
              {group.rows.map((row) => <Row key={row.label} title={row.label} trailing={row.value} />)}
            </RowGroup>
          ))}
        </div>
      ) : null}
    </div>
  );
}
