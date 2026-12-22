"use client";

import { EraserIcon, LayersIcon, RefreshCwIcon, ScissorsIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { JSX } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { readPairingToken } from "../../platform/browser-storage";
import { haptic } from "../../platform/haptic";
import { DaemonApi } from "../../runtime/rpc-client";
import { showToast } from "../Notices";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Notice } from "../ui/Notice";
import { BottomSheet } from "../ui/Sheet";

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
      title="Context breakdown"
      description={
        data
          ? contextWindow
            ? `~${fmtTokens(totalEst)} / ${fmtTokens(contextWindow)} tokens · ${data.messageCount} messages`
            : `~${fmtTokens(totalEst)} estimated tokens · ${data.messageCount} messages`
          : undefined
      }
      headerActions={
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Refresh breakdown"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCwIcon className={`size-4 ${loading ? "animate-spin" : ""}`} aria-hidden />
        </Button>
      }
      testId="context-breakdown-sheet"
    >
      <div className="space-y-4 px-4 pb-5">
        {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}

        {loading && !data ? (
          <div className="flex items-center justify-center py-10">
            <Spinner size={20} label="Measuring context" />
          </div>
        ) : data ? (
          <>
            <div className="space-y-3 rounded-lg border border-border-subtle bg-surface-2 p-3.5">
              <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-3">
                {segments.map((seg) => (
                  <div
                    key={seg.key}
                    className={seg.color}
                    style={{ width: `${Math.max(2, (seg.tokens / barTotal) * 100)}%` }}
                    title={`${seg.label}: ~${fmtTokens(seg.tokens)} tokens`}
                  />
                ))}
              </div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2 pt-0.5 text-meta">
                {segments.map((seg) => (
                  <div key={seg.key} className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
                      <span className={`size-2 shrink-0 rounded-full ${seg.color}`} aria-hidden />
                      <span className="truncate">{seg.label}</span>
                    </span>
                    <span className="shrink-0 font-medium tabular-nums text-foreground">
                      {fmtTokens(seg.tokens)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {data.topTools.length > 0 ? (
              <div className="space-y-1.5">
                <h3 className="px-1 text-meta font-medium text-muted-foreground">Heaviest tool outputs</h3>
                <div className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border-subtle bg-surface-2">
                  {data.topTools.map((tool, i) => (
                    <button
                      key={`${tool.entryId}-${i}`}
                      type="button"
                      disabled={!tool.entryId || !onJumpToEntry}
                      onClick={() => {
                        if (tool.entryId && onJumpToEntry) {
                          onOpenChange(false);
                          onJumpToEntry(tool.entryId);
                        }
                      }}
                      className="pressable flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2 text-left disabled:opacity-70"
                    >
                      <span className="shrink-0 rounded-sm bg-surface-3 px-1.5 py-0.5 text-code text-foreground">
                        {tool.tool}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">
                        {tool.label || "output"}
                      </span>
                      <span className="shrink-0 text-meta font-medium tabular-nums text-foreground">
                        ~{fmtTokens(tool.estimatedTokens)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="space-y-2 pt-1">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    onOpenChange(false);
                    onCompact();
                  }}
                  className="h-11 gap-1.5"
                >
                  <LayersIcon className="size-4" aria-hidden />
                  Compact
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    onOpenChange(false);
                    onShake();
                  }}
                  className="h-11 gap-1.5"
                >
                  <ScissorsIcon className="size-4" aria-hidden />
                  Trim outputs
                </Button>
              </div>

              {confirmClear ? (
                <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-tint p-3">
                  <span className="min-w-0 flex-1 text-meta text-foreground">
                    Clear all model context in this chat?
                  </span>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    disabled={clearing || busy}
                    onClick={() => void handleClear()}
                  >
                    {clearing ? "Clearing…" : "Clear"}
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy || clearing}
                  onClick={() => setConfirmClear(true)}
                  data-testid="context-clear-button"
                  className="h-11 w-full gap-1.5 text-danger hover:text-danger"
                >
                  <EraserIcon className="size-4" aria-hidden />
                  Clear context (/clear)
                </Button>
              )}
            </div>
          </>
        ) : null}
      </div>
    </BottomSheet>
  );
}
