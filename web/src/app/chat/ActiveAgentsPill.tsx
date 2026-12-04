import { ChevronRightIcon, CircleAlertIcon } from "lucide-react";
import { memo, useEffect, useMemo, useState, type JSX } from "react";

import { cn } from "@/lib/utils";
import {
  selectActiveAgentCount,
  selectActivity,
  selectSessionTurn,
  type OmpStoreApi,
} from "../../runtime/omp-store";
import { runningAgentsText } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { agentCounts } from "../tools/agent-status";
import { StatusRing } from "../ui/Status";

export interface ActiveAgentsPillProps {
  store: OmpStoreApi;
  sessionPath: string | null;
  onOpenAgents: () => void;
}

/**
 * Compact one-line indicator above the composer showing how many subagents are
 * actively running (or need input) right now, even while the main turn is also
 * running. Tapping opens the Workspace -> Agents tab directly without crowding
 * the chat with per-agent summaries.
 *
 * Subscribes to its own store slices so agent roster updates never re-render
 * the transcript or ChatScreen.
 */
export const ActiveAgentsPill = memo(function ActiveAgentsPill({
  store,
  sessionPath,
  onOpenAgents,
}: ActiveAgentsPillProps): JSX.Element | null {
  const path = sessionPath ?? "";
  const activeAgentCount = useStoreValue(store, (s) => selectActiveAgentCount(s, path));
  const liveAgents = useStoreValue(store, (s) => s.liveAgents);
  const messages = useStoreValue(store, (s) => s.messages);
  const settledAgents = useStoreValue(store, (s) => s.settledAgents);
  const working = useStoreValue(store, (s) => selectSessionTurn(s, path) === "running");
  const turnStartedAt = useStoreValue(store, (s) =>
    selectSessionTurn(s, path) === "running" ? selectActivity(s, path)?.turnStartedAt : undefined,
  );
  const [clock, setClock] = useState(0);
  const derived = useMemo(
    () =>
      path
        ? agentCounts(liveAgents, messages, {
          live: working,
          turnStartedAt,
          now: Math.max(Date.now(), clock),
          settled: settledAgents,
        })
        : { working: 0, needsYou: 0 },
    [path, liveAgents, messages, working, turnStartedAt, settledAgents, clock],
  );
  useEffect(() => {
    if (derived.recheckAt === undefined) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(0, derived.recheckAt - Date.now()) + 1,
    );
    return () => window.clearTimeout(timer);
  }, [derived.recheckAt]);

  const running = Math.max(activeAgentCount, derived.working);
  const needsYou = derived.needsYou;
  if (!path || (running === 0 && needsYou === 0)) return null;

  const runningLabel = runningAgentsText(running);
  const needsLabel = needsYou > 0 ? `${needsYou} ${needsYou === 1 ? "agent needs" : "agents need"} you` : null;
  const urgentOnly = running === 0 && needsYou > 0;
  const label = urgentOnly ? needsLabel! : runningLabel!;
  const ariaLabel = needsYou > 0 && running > 0
    ? `${runningLabel}, ${needsYou} waiting for input. Open agents`
    : `${label}. Open agents`;

  return (
    <div className="mx-3 mb-1.5 flex shrink-0 items-center">
      <button
        type="button"
        role="status"
        data-testid="active-agents"
        data-state={urgentOnly ? "needs-you" : "running"}
        aria-label={ariaLabel}
        onClick={onOpenAgents}
        className={cn(
          "pressable relative inline-flex min-h-9 max-w-full items-center gap-2 rounded-full border pl-3 pr-2.5 text-meta font-medium outline-none transition-colors after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring",
          urgentOnly
            ? "border-hairline bg-warning-tint text-warning active:opacity-85"
            : "border-hairline bg-surface-2 text-foreground active:bg-surface-3",
        )}
      >
        {urgentOnly ? (
          <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
        ) : (
          <StatusRing />
        )}
        <span className="min-w-0 truncate tabular-nums">{label}</span>
        {!urgentOnly && needsYou > 0 ? (
          <span
            aria-hidden
            className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning px-1 text-[0.6875rem] font-semibold leading-none text-warning-foreground tabular-nums"
          >
            {needsYou}
          </span>
        ) : null}
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0", urgentOnly ? "text-warning" : "text-muted-foreground")}
        />
      </button>
    </div>
  );
});
