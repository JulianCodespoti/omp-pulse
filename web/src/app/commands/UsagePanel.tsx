"use client";

import {
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  BotIcon,
  BrainIcon,
  CircleDollarSignIcon,
  DatabaseIcon,
  DatabaseZapIcon,
  MessagesSquareIcon,
  SigmaIcon,
  SparklesIcon,
  UserRoundIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type JSX } from "react";

import { cn } from "@/lib/utils";
import { MeterBlock } from "@/app/ui/ContextMeter";
import { ContextRow } from "@/app/ui/ContextRing";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { ProviderLogo } from "@/app/ui/ProviderLogo";
import { Row, RowGroup, RowSkeleton } from "@/app/ui/Row";
import { SheetError } from "@/app/ui/Sheet";
import type { FormatResult, FormattedSection } from "./format-result";
import { providerLabel } from "@/app/sessions/ModelPicker";
import { amountText, limitTitle, plansByProvider, timeLeft, type Plan, type PlanLimit, type PlanLimitsState } from "@/domain/plan-limits";

/** What each count is, for the eye: the labels are format-result.ts's. */
const COUNT_ICON: Record<string, LucideIcon> = {
  "User messages": UserRoundIcon,
  "Assistant messages": BotIcon,
  "Tool calls": WrenchIcon,
  "Total turns": MessagesSquareIcon,
  "Total messages": MessagesSquareIcon,
  "Input tokens": ArrowDownToLineIcon,
  "Output tokens": ArrowUpFromLineIcon,
  "Reasoning tokens": BrainIcon,
  "Cache read": DatabaseIcon,
  "Cache write": DatabaseZapIcon,
  "Total tokens": SigmaIcon,
};

const COUNTED = "Since the last compaction or branch";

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

/** The counts while the chat's agent is asked for them, as large as they will be: a sheet that grew then would move what is being read. */
function CountsSkeleton(): JSX.Element {
  return (
    <div className="space-y-6" data-testid="usage-details-loading">
      <div role="status" className="sr-only">Counting messages and tokens…</div>
      <RowGroup title="Messages">{Array.from({ length: 5 }, (_, i) => <RowSkeleton key={i} leading />)}</RowGroup>
      <RowGroup title="Tokens" footer={COUNTED}>{Array.from({ length: 6 }, (_, i) => <RowSkeleton key={i} leading />)}</RowGroup>
    </div>
  );
}

/** Stand in for the accounts as well as their meters. */
function LimitsSkeleton(): JSX.Element {
  return (
    <RowGroup title="Plan limits" testId="usage-limits-loading" className="grow [&>[data-slot=row-group-list]]:grow">
      <div role="status" aria-busy="true" className="flex grow flex-col divide-y divide-hairline">
        <span className="sr-only">Checking provider limits…</span>
        <RowSkeleton leading subtitle />
        {[0, 1, 2, 3].map((i) => (
          <div key={i} aria-hidden className="flex grow flex-col justify-center gap-2.5 px-4 py-3.5">
            <div className="flex items-center justify-between gap-3">
              <span className="h-3.5 w-2/5 rounded-full bg-foreground/10" />
              <span className="h-3 w-1/5 rounded-full bg-foreground/10" />
            </div>
            <span className="h-1.5 w-full rounded-full bg-foreground/10" />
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
      <section aria-label="Plan limits" data-testid="usage-limits-error" className="space-y-2">
        <SheetError message={humanizeDaemonError(limits.error)} onRetry={onRetry} />
        {recovery ? <RowGroup><Row title={recovery.label} chevron onClick={recovery.onClick} /></RowGroup> : null}
      </section>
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
    <div data-testid="usage-limits" className="space-y-6">
      {plansByProvider(limits.plans).map(([provider, plans]) => (
        <RowGroup key={provider} aria-label={providerLabel(provider)}>
          {plans.map((plan, index) => (
            <div key={plan.account ?? index} role="group" aria-label={plan.account ?? providerLabel(provider)} className="flex min-w-0 flex-col">
              <Row leading={<ProviderLogo provider={provider} className="size-[22px]" />} title={<span className="font-medium">{providerLabel(provider)}</span>} subtitle={plan.account} />
              <div className="divide-y divide-hairline">
                {plan.limits.map((limit, at) => <LimitMeter key={at} provider={providerLabel(provider)} limit={limit} now={now} />)}
                {plan.savedResets || plan.notes.length ? (
                  <div className="space-y-1 px-4 py-3 text-note text-tertiary">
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
      ? "Only the messages loaded on this device"
      : COUNTED;

  return (
    // This visit starts at the sheet's full height. A timeout can reduce
    // both sets of figures to two notices, moving Close down under a tap
    // and back up again on Retry. Leave short, synchronous /stats alone.
    <div className="space-y-6" data-sheet-fill={limits ? "" : undefined}>
      {/* Account count is unknown. Two placeholder meters let the reader start
          reading counts which then jumped a screen. Reserve the first page of
          the sheet (88dvh less its header) until we know. Counts are still a
          scroll away: let the browser anchor to them, never the placeholder. */}
      <div className={cn("flex flex-col gap-6 [overflow-anchor:none]", limits === "loading" && "min-h-[calc(88dvh-76px)]")}>
        {progress || cost ? (
          <RowGroup title="This chat" testId="usage-summary">
            {progress ? (
              <ContextRow
                percent={progress.percent}
                used={progress.used}
                total={progress.max}
                note={progress.tint === "red" ? <span className="text-note text-danger">Almost full. It may be compacted soon.</span> : null}
                testId="usage-context"
              />
            ) : null}
            {cost ? (
              <Row
                leading={<CircleDollarSignIcon />}
                title="Cost"
                subtitle={cost.scope || undefined}
                trailing={cost.value}
                testId="usage-cost"
              />
            ) : null}
            {aiCredits ? (
              <Row
                leading={<SparklesIcon />}
                title="AI credits"
                subtitle={aiCredits.scope}
                trailing={aiCredits.value}
                testId="usage-ai-credits"
              />
            ) : null}
          </RowGroup>
        ) : null}

        {limits ? <Limits limits={limits} onRetry={onRetryLimits} /> : null}
      </div>

      {counts === "loading" ? <CountsSkeleton /> : counts ? (
        <div data-testid="usage-details-error"><SheetError message={counts.error} /></div>
      ) : null}
      {groups.length > 0 ? (
        <div className="space-y-6" data-testid="usage-details">
          {groups.map((group, index) => (
            <RowGroup key={group.title} title={group.title} footer={index === groups.length - 1 ? footer : undefined}>
              {group.rows.map((row) => {
                const Icon = COUNT_ICON[row.label];
                return <Row key={row.label} leading={Icon ? <Icon /> : undefined} title={row.label} trailing={row.value} />;
              })}
            </RowGroup>
          ))}
        </div>
      ) : null}
    </div>
  );
}
