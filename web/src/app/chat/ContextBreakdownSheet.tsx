"use client";

import { BotIcon, EraserIcon, FileTextIcon, ListChecksIcon, Minimize2Icon, RefreshCwIcon, ScissorsIcon, SearchIcon, TerminalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { JSX } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { haptic } from "../../platform/haptic";
import { DaemonApi } from "../../runtime/rpc-client";
import { showToast } from "../Notices";
import { toolKind, type ToolKind } from "../parts/tools/describe";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { IconAction } from "../ui/IconAction";
import { Notice } from "../ui/Notice";
import { Row, RowGroup } from "../ui/Row";
import { BottomSheet, ConfirmSheet, SheetLoading } from "../ui/Sheet";

const TOOL_ICON: Record<ToolKind, LucideIcon> = {
  bash: TerminalIcon, file: FileTextIcon, search: SearchIcon, task: BotIcon, todo: ListChecksIcon, generic: WrenchIcon,
};

type Breakdown = Awaited<ReturnType<DaemonApi["contextBreakdown"]>>;

function fmtTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

/**
 * Instant, zero-LLM-cost breakdown of what is occupying this chat's context
 * window (User, Assistant, Thinking, Tool outputs, Images + heaviest individual
 * tool results), paired with one-tap Compact, Shake, and Clear context actions.
 */
export function ContextBreakdownSheet({
  open,
  onOpenChange,
  sessionPath,
  contextWindow,
  busy,
  onCompact,
  onShake,
  onCleared,
  onJumpToEntry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionPath: string | null;
  contextWindow?: number;
  busy: boolean;
  onCompact: () => void;
  onShake: () => void;
  onCleared: () => void;
  onJumpToEntry?: (entryId: string) => void;
}): JSX.Element {
  const [data, setData] = useState<Breakdown | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async () => {
    if (!sessionPath) return;
    const token = readPairingToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const res = await new DaemonApi(token).contextBreakdown(sessionPath);
      setData(res);
    } catch (e: unknown) {
      setError(humanizeDaemonError(e));
    } finally {
      setLoading(false);
    }
  }, [sessionPath]);

  useEffect(() => {
    if (!open) {
      setConfirmClear(false);
      return;
    }
    void load();
  }, [open, load]);

  const handleClear = async () => {
    if (!sessionPath || clearing || busy) return;
    const token = readPairingToken();
    if (!token) return;
    setClearing(true);
    setError(null);
    haptic("light");
    try {
      await new DaemonApi(token).clearContext(sessionPath);
      showToast("Context cleared", "info");
      onOpenChange(false);
      onCleared();
    } catch (e: unknown) {
      setError(humanizeDaemonError(e));
    } finally {
      setClearing(false);
      setConfirmClear(false);
    }
  };

  const segments = data
    ? [
      { key: "tools", label: "Tool outputs", tokens: data.categories.toolResults.estimatedTokens + data.categories.toolCalls.estimatedTokens, color: "bg-warning" },
      { key: "assistant", label: "Assistant", tokens: data.categories.assistant.estimatedTokens, color: "bg-primary" },
      { key: "thinking", label: "Thinking", tokens: data.categories.thinking.estimatedTokens, color: "bg-running" },
      { key: "user", label: "Your prompts", tokens: data.categories.user.estimatedTokens, color: "bg-success" },
      { key: "images", label: `Images (${data.categories.images.count})`, tokens: data.categories.images.estimatedTokens, color: "bg-danger" },
    ].filter((s) => s.tokens > 0)
    : [];

  const totalEst = data?.estimatedTokens ?? 0;
  const barTotal = Math.max(1, totalEst);

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Context"
      description={
        data
          ? [
            contextWindow ? `${fmtTokens(totalEst)} of ${fmtTokens(contextWindow)}` : fmtTokens(totalEst),
            `${data.messageCount} ${data.messageCount === 1 ? "message" : "messages"}`,
          ].join(" · ")
          : undefined
      }
      headerActions={<IconAction Icon={RefreshCwIcon} label="Refresh breakdown" disabled={loading} aria-busy={loading} onClick={() => void load()} />}
      testId="context-breakdown-sheet"
    >
      <div className="space-y-6 pb-2">
        {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}

        {loading && !data ? <SheetLoading label="Measuring context" /> : data ? (
          <>
            <div>
              <div aria-hidden className="mx-4 mb-4 flex h-2.5 overflow-hidden rounded-full bg-surface-3">
                {segments.map((seg) => (
                  <div key={seg.key} className={seg.color} style={{ width: `${Math.max(2, (seg.tokens / barTotal) * 100)}%` }} />
                ))}
              </div>
              <RowGroup aria-label="What fills it">
                {segments.map((seg) => (
                  <Row
                    key={seg.key}
                    leading={<span className={`size-3 rounded-full ${seg.color}`} />}
                    title={seg.label}
                    trailing={fmtTokens(seg.tokens)}
                  />
                ))}
              </RowGroup>
            </div>

            {data.topTools.length > 0 ? (
              <RowGroup title="Largest results">
                {data.topTools.map((tool, i) => {
                  const entry = tool.entryId;
                  const Icon = TOOL_ICON[toolKind(tool.tool)];
                  return (
                    <Row
                      key={`${entry}-${i}`}
                      leading={<Icon />}
                      title={tool.label || "Output"}
                      subtitle={tool.tool}
                      trailing={fmtTokens(tool.estimatedTokens)}
                      onClick={entry && onJumpToEntry ? () => { onOpenChange(false); onJumpToEntry(entry); } : undefined}
                    />
                  );
                })}
              </RowGroup>
            ) : null}

            <RowGroup>
              <Row leading={<Minimize2Icon />} title="Compact" chevron disabled={busy} onClick={() => { onOpenChange(false); onCompact(); }} />
              <Row leading={<ScissorsIcon />} title="Trim outputs" disabled={busy} onClick={() => { onOpenChange(false); onShake(); }} />
              <Row leading={<EraserIcon />} title="Clear context" destructive disabled={busy || clearing} testId="context-clear-button" onClick={() => setConfirmClear(true)} />
            </RowGroup>
          </>
        ) : null}
      </div>
      <ConfirmSheet
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear context?"
        description="omp forgets everything in this chat. You keep the messages."
        confirmLabel="Clear"
        testId="context-clear-confirm"
        onConfirm={() => { setConfirmClear(false); void handleClear(); }}
      />
    </BottomSheet>
  );
}
