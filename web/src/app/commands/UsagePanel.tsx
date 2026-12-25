"use client";

import { useState, type JSX } from "react";

import { formatTokens, MeterBlock } from "@/app/ui/ContextMeter";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup } from "@/app/ui/Row";
import { SheetError } from "@/app/ui/Sheet";
import type { FormatResult, FormattedSection } from "./format-result";
import { providerLabel } from "@/app/sessions/ModelPicker";
import { cn } from "@/lib/utils";
import { amountText, limitTitle, plansByProvider, timeLeft, type Plan, type PlanLimit, type PlanLimitsState } from "@/domain/plan-limits";

const COUNTED = "Counts cover the current context and restart after a compaction or branch.";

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
      detailMono={false}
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

/** The counts while the chat's agent is asked for them, as large as they will be: a sheet that grew then would move what is being read. */
function CountsSkeleton(): JSX.Element {
  const bar = (width: string) => <span className="flex h-[1lh] items-center"><span className={cn("h-3 rounded-sm bg-surface-3", width)} /></span>;
  return (
    <RowGroup inset="sheet" title="Details" footer={COUNTED} testId="usage-details-loading">
      <div role="status" className="sr-only">Counting messages and tokens…</div>
      {[5, 6].map((rows) => (
        <div key={rows} aria-hidden className="px-4 py-3.5">
          <div className="pb-2.5 text-meta">{bar("w-1/6")}</div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-3">
            {Array.from({ length: rows }, (_, i) => (
              <div key={i}>
                <div className="text-meta">{bar("w-3/5")}</div>
                <div className="font-mono text-ui">{bar("w-2/5")}</div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </RowGroup>
  );
}

/** The shape of two meters while omp is asked for the limits. */
function LimitsSkeleton(): JSX.Element {
  return (
    <RowGroup inset="sheet" title="Plan limits" testId="usage-limits-loading">
      <div role="status" aria-busy="true" className="divide-y divide-hairline">
        <span className="sr-only">Checking provider limits…</span>
        {[0, 1].map((i) => (
          <div key={i} aria-hidden className="flex flex-col gap-2.5 px-4 py-3.5">
            <div className="flex items-center justify-between gap-3">
              <span className="h-3.5 w-2/5 rounded-sm bg-surface-3" />
              <span className="h-3 w-1/5 rounded-sm bg-surface-3" />
            </div>
            <span className="h-1.5 w-full rounded-full bg-surface-3" />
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
      <RowGroup inset="sheet" title="Plan limits" testId="usage-limits-error">
        <div className="px-4 py-1">
          <SheetError message={humanizeDaemonError(limits.error)} onRetry={onRetry} />
        </div>
        {recovery ? <Row title={recovery.label} chevron onClick={recovery.onClick} /> : null}
      </RowGroup>
    );
  }
  if (limits.plans.length === 0) {
    return (
      <RowGroup inset="sheet" title="Plan limits" testId="usage-limits">
        <Row title="No plan limits reported" />
      </RowGroup>
    );
  }
  return (
    <div data-testid="usage-limits" className="space-y-5">
      {plansByProvider(limits.plans).map(([provider, plans]) => (
        <RowGroup key={provider} inset="sheet" title={providerLabel(provider)}>
          {plans.map((plan, index) => (
            <div key={plan.account ?? index} role="group" aria-label={plan.account ?? providerLabel(provider)} className="flex min-w-0 flex-col">
              {plan.account ? (
                <div className="truncate border-b border-hairline bg-surface-3/35 px-4 py-2 text-meta text-muted-foreground">{plan.account}</div>
              ) : null}
              <div className="divide-y divide-hairline">
                {plan.limits.map((limit, at) => <LimitMeter key={at} provider={providerLabel(provider)} limit={limit} now={now} />)}
                {plan.savedResets || plan.notes.length ? (
                  <div className="space-y-1 px-4 py-2.5 text-meta text-muted-foreground">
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
 * The Usage surface: this conversation first (context fill and one cost),
 * then plan limits per provider, then the token and message counts as a dense
 * mono grid.
 */
export function UsagePanel({
  formatted,
  limits,
  counts,
  provenance,
  onRetryLimits,
}: {
  formatted: FormatResult;
  limits?: PlanLimitsState;
  counts?: "loading" | { error: string };
  provenance?: "live" | "derived";
  onRetryLimits?: () => void;
}): JSX.Element {
  const progress = formatted.progress;
  const cost = formatted.usage?.cost;
  const aiCredits = formatted.usage?.aiCredits;
  const groups: FormattedSection[] = formatted.usage?.groups ?? (formatted.rows.length ? [{ title: "Details", rows: formatted.rows }] : []);
  const footer =
    provenance === "derived"
      ? "Counts cover only the messages loaded on this device; older messages may not be included."
      : COUNTED;

  const contextUsed = progress && progress.max > 0 ? formatTokens(progress.used) : "";
  const contextTotal = progress && progress.max > 0 ? formatTokens(progress.max) : "";
  const contextRounded = progress ? Math.round(Math.min(100, Math.max(0, progress.percent))) : 0;
  const contextDetail = contextUsed && contextTotal
    ? `${contextUsed} / ${contextTotal} · ${contextRounded}%`
    : `${contextRounded}%`;

  return (
    <div className="space-y-5">
      {progress || cost ? (
        <RowGroup inset="sheet" title="This conversation" testId="usage-summary">
          {progress ? (
            <MeterBlock
              label="Context"
              detail={contextDetail}
              percent={progress.percent}
              ariaLabel={`Context ${contextRounded}% used`}
              testId="usage-context"
              className="px-4 py-3.5"
              secondary={
                progress.tint === "red"
                  ? "Context is almost full. Compaction may run soon."
                  : progress.tint === "amber"
                    ? "Context is getting full."
                    : undefined
              }
            />
          ) : null}
          {cost ? (
            <Row
              title="Cost"
              subtitle={cost.scope || undefined}
              trailing={<span className="font-mono text-ui font-semibold tabular-nums text-foreground">{cost.value}</span>}
              testId="usage-cost"
            />
          ) : null}
          {aiCredits ? (
            <Row
              title="AI credits"
              subtitle={aiCredits.scope}
              trailing={<span className="font-mono text-ui font-semibold tabular-nums text-foreground">{aiCredits.value}</span>}
              testId="usage-ai-credits"
            />
          ) : null}
        </RowGroup>
      ) : null}

      {limits ? <Limits limits={limits} onRetry={onRetryLimits} /> : null}

      {counts === "loading" ? <CountsSkeleton /> : counts ? (
        <RowGroup inset="sheet" title="Details" testId="usage-details-error">
          <div className="px-4 py-1"><SheetError message={counts.error} /></div>
        </RowGroup>
      ) : null}
      {groups.length > 0 ? (
        <RowGroup inset="sheet" title="Details" footer={footer} testId="usage-details">
          {groups.map((group) => (
            <div key={group.title} className="px-4 py-3.5">
              <h3 className="pb-2.5 text-meta font-medium text-muted-foreground">{group.title}</h3>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
                {group.rows.map((row) => (
                  <div key={row.label} className="min-w-0">
                    <dt className="text-meta text-muted-foreground">{row.label}</dt>
                    <dd className="font-mono text-ui font-medium tabular-nums text-foreground">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </RowGroup>
      ) : null}
    </div>
  );
}
