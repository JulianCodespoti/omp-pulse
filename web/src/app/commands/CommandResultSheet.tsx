"use client";

import { useEffect } from "react";
import type { JSX } from "react";
import {
  BookOpenIcon, BotIcon, CircleDashedIcon, FileTextIcon, HashIcon, InboxIcon, LayersIcon, ListEndIcon, MessagesSquareIcon,
  Minimize2Icon, ScrollTextIcon, WrenchIcon, type LucideIcon,
} from "lucide-react";

import { Markdown } from "@/components/markdown";
import { showToast } from "@/app/Notices";
import { formatTokens, MeterBlock } from "@/app/ui/ContextMeter";
import { BottomSheet } from "@/app/ui/Sheet";
import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup } from "@/app/ui/Row";
import { formatCommandResult } from "./format-result";
import { parseContextReport, type ContextReport } from "./context-report";
import type { PlanLimitsState } from "@/domain/plan-limits";
import { UsagePanel } from "./UsagePanel";
import { cn } from "@/lib/utils";

export interface CommandResult {
  command: string;
  title: string;
  ok: boolean;
  data?: unknown;
  message?: string;
  /** Original failure, kept separate from the display copy for recovery routing. */
  recoveryError?: unknown;
  /** Plain text a slash command printed (omp's `command_output`). */
  output?: string;
  /** Plan limits of the signed-in accounts, under the figures of `/usage`. */
  limits?: PlanLimitsState;
  /** The counts of `/usage` while its agent has not said them. */
  counts?: "loading" | { error: string };
  /** The tap that `/usage` answers. */
  asked?: object;
  /** Where the figures came from — shown as a quiet footer in the sheet. */
  provenance?: "live" | "derived";
}

const tokenCount = new Intl.NumberFormat("en-US");

/** What fills the context, for the eye: the labels are omp's. */
const CATEGORY_ICON: Partial<Record<string, LucideIcon>> = {
  "system prompt": ScrollTextIcon,
  "system tools": WrenchIcon,
  tools: WrenchIcon,
  "system context": FileTextIcon,
  skills: BookOpenIcon,
  agents: BotIcon,
  messages: MessagesSquareIcon,
  "auto-compact reserve": Minimize2Icon,
  free: CircleDashedIcon,
};

/** The same for the facts of a chat: the labels are format-result.ts's. */
const FACT_ICON: Partial<Record<string, LucideIcon>> = {
  Messages: MessagesSquareIcon,
  Queued: ListEndIcon,
  Chat: HashIcon,
};

/** omp's `/context` breakdown: the whole window, then what fills it. */
function ContextBreakdown({ report }: { report: ContextReport }) {
  const usedTokens = Math.round((report.percent / 100) * report.contextWindow);
  const usedLabel = formatTokens(usedTokens);
  const totalLabel = formatTokens(report.contextWindow);
  const detail = usedLabel && totalLabel
    ? `${usedLabel} / ${totalLabel} · ${report.percent}%`
    : `${report.percent}%`;
  return (
    <div data-testid="context-breakdown" className="space-y-6">
      <RowGroup aria-label="Context">
        <MeterBlock
          label="Context"
          detail={detail}
          percent={report.percent}
          ariaLabel={`Context usage ${report.percent} percent`}
          className="px-4 py-3.5"
        />
      </RowGroup>
      {report.categories.length > 0 ? (
        <RowGroup aria-label="What fills it">
          {report.categories.map((category) => {
            const kind = category.label.toLowerCase();
            const Icon = CATEGORY_ICON[kind] ?? LayersIcon;
            return (
              <div key={category.label} data-testid="context-category" className="flex items-center gap-3.5 px-4 py-3">
                <Icon aria-hidden className="size-[22px] shrink-0 text-foreground" strokeWidth={1.75} />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span className="min-w-0 truncate text-row text-foreground">{category.label}</span>
                      <span className="shrink-0 text-note tabular-nums text-tertiary">{category.percent}%</span>
                    </span>
                    <span className="shrink-0 text-note tabular-nums text-tertiary">
                      {tokenCount.format(category.tokens)}
                    </span>
                  </div>
                  <div aria-hidden className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/12">
                    <div
                      className={cn("h-full rounded-full", kind === "free" ? "bg-muted-foreground/45" : "bg-primary-text")}
                      style={{ width: `${Math.min(100, Math.max(category.percent >= 1 ? 2 : 0, category.percent))}%` }}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </RowGroup>
      ) : null}
      {report.notes.length > 0 ? (
        <p className="whitespace-pre-wrap break-words px-4 text-note text-tertiary">{report.notes.join("\n")}</p>
      ) : null}
    </div>
  );
}

// A command that declined because there was nothing to do (compacting a
// short session) is not a failure; showing it as a red error alarmed people
// over a no-op.
const REFUSAL = /^nothing to\b|too small|already\b|no changes\b/i;

function refusalText(message: string): string {
  if (/nothing to compact/i.test(message)) return "Nothing to compact yet.";
  return message;
}

// Rows the context progress card already shows; listing them again in the
// table said every figure twice.
const PROGRESS_LABELS: Record<string, true> = {
  Used: true,
  "Used tokens": true,
  Usage: true,
  "Context used": true,
  "Context window": true,
};

export function CommandResultSheet({
  result,
  contextFallback,
  onOpenChange,
  onRetry,
  onRetryLimits,
}: {
  result: CommandResult | null;
  contextFallback?: { percent: number; used?: number; window?: number };
  onOpenChange: (v: boolean) => void;
  onRetry?: () => void;
  /** Re-asks omp for the provider limits of a Usage result. */
  onRetryLimits?: () => void;
}): JSX.Element {
  // A command that declined because there was nothing to do is a passing
  // remark, not a destination: say it in a toast and never open the sheet.
  const refusal = result && !result.ok && result.message && REFUSAL.test(result.message) ? refusalText(result.message) : null;
  useEffect(() => {
    if (!refusal) return;
    showToast(refusal, "info");
    onOpenChange(false);
    // Keyed on the result, not the callback: a parent re-render must not
    // repeat the toast.
  }, [result]);
  const open = result !== null && refusal === null;
  // Callers often title with the raw `/command`; the sheet reads it as a word.
  const rawTitle = result?.title ?? result?.command ?? "Result";
  const bare = rawTitle.replace(/^\/+/, "");
  const title = rawTitle.startsWith("/") ? bare.charAt(0).toUpperCase() + bare.slice(1) : rawTitle;

  let content: React.ReactNode;
  if (!result || refusal) {
    content = null;
  } else if (!result.ok) {
    content = (
      <Notice
        tone="danger"
        action={errorRecoveryAction(result.recoveryError ?? result.message) ?? (onRetry ? { label: "Retry", onClick: onRetry } : undefined)}
        testId="command-error"
      >
        {humanizeDaemonError(result.message ?? "")}
      </Notice>
    );
  } else if (result.output !== undefined) {
    // What a command printed. Reports often arrive fenced; fenced text is
    // already preformatted, plain text keeps its own line breaks. omp's
    // `/context` table is redrawn as rows; any other text with bar glyphs is
    // a terminal table and only lines up in a monospace face.
    const context = result.command === "/context" ? parseContextReport(result.output) : null;
    content = context ? (
      <ContextBreakdown report={context} />
    ) : /^\s*```/.test(result.output) ? (
      <div data-testid="command-output">
        <Markdown>{result.output}</Markdown>
      </div>
    ) : /[█░▓▒]/.test(result.output) ? (
      <pre data-testid="command-output" className="overflow-x-auto rounded-xl bg-card px-4 py-3.5 text-code text-foreground">{result.output}</pre>
    ) : (
      <p data-testid="command-output" className="whitespace-pre-wrap break-words rounded-xl bg-card px-4 py-3.5 text-row text-foreground">{result.output}</p>
    );
  } else {
    const formatted = formatCommandResult(result.command, result.data);
    // An owner can report spend but no context usage. Keep the same reading
    // the user tapped; never replace a fresh value from the owner's report.
    if (contextFallback && !formatted.progress && result.command === "/usage") {
      const { percent, used, window } = contextFallback;
      formatted.progress = {
        percent,
        used: used ?? 0,
        max: used === undefined ? 0 : window ?? 0,
        tint: percent >= 90 ? "red" : percent >= 70 ? "amber" : "default",
      };
    }
    const hasProgress = !!formatted.progress;
    const rows = hasProgress ? formatted.rows.filter((r) => !PROGRESS_LABELS[r.label]) : formatted.rows;
    const sections = (hasProgress
      ? formatted.sections?.map((s) => ({ ...s, rows: s.rows.filter((r) => !PROGRESS_LABELS[r.label]) }))
      : formatted.sections
    )?.filter((s) => s.rows.length > 0);

    const hasSections = !!sections && sections.length > 0;
    const hasRows = rows.length > 0;
    const hasJson = !!formatted.rawJson && !formatted.rows.length && !hasProgress;

    const kv = (list: { label: string; value: React.ReactNode }[], title?: string) => (
      <RowGroup title={title}>
        {list.map((r) => {
          const Icon = FACT_ICON[r.label];
          return <Row key={r.label} leading={Icon ? <Icon /> : undefined} title={r.label} trailing={r.value} />;
        })}
      </RowGroup>
    );
    const p = formatted.progress;
    const pRounded = p ? Math.round(Math.min(100, Math.max(0, p.percent))) : 0;
    const pUsed = p && p.max > 0 ? formatTokens(p.used) : "";
    const pTotal = p && p.max > 0 ? formatTokens(p.max) : "";
    const pDetail = pUsed && pTotal ? `${pUsed} / ${pTotal} · ${pRounded}%` : `${pRounded}%`;

    content = formatted.usage || result.limits ? (
      <UsagePanel formatted={formatted} limits={result.limits} counts={result.counts} provenance={result.provenance} onRetryLimits={onRetryLimits} />
    ) : (
      <div className="space-y-6">
        {p ? (
          <RowGroup aria-label="Context">
            <MeterBlock
              label="Context"
              detail={pDetail}
              percent={p.percent}
              ariaLabel={`Context ${pRounded}% used`}
              testId="usage-context"
              className="px-4 py-3.5"
              secondary={p.tint === "red" ? "Almost full. It may be compacted soon." : undefined}
            />
          </RowGroup>
        ) : null}

        {hasSections ? (
          sections!.map((sec) => <div key={sec.title}>{kv(sec.rows, sec.title)}</div>)
        ) : hasRows ? (
          kv(rows)
        ) : null}

        {hasJson ? <Markdown>{`\`\`\`json\n${formatted.rawJson}\n\`\`\``}</Markdown> : null}

        {!hasRows && !hasSections && !hasProgress && !hasJson ? (
          <EmptyState icon={<InboxIcon />} title="Nothing to show" className="py-2" />
        ) : null}
      </div>
    );
  }

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      keepRowsOnExit
      testId="command-result-sheet"
    >
      {content}
    </BottomSheet>
  );
}
