import { ChevronRightIcon, CircleAlertIcon, XIcon } from "lucide-react";
import { memo, useMemo, type JSX } from "react";

import { cn } from "@/lib/utils";
import { desktopAgentsFromSnapshot } from "../../domain/desktop-agents";
import { haptic } from "../../platform/haptic";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { runningAgentsText } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { useRunningAgents } from "./session-tracking";
import { StatusRing } from "../ui/Status";

export interface ComposerSubagentTarget {
  id: string;
  name: string;
}

export interface ActiveAgentsPillProps {
  store: OmpStoreApi;
  sessionPath: string | null;
  onOpenAgents: () => void;
  /** Currently targeted subagent in the main composer, or null for the main agent. */
  targetAgent?: ComposerSubagentTarget | null;
  onSelectTargetAgent?: (agent: ComposerSubagentTarget | null) => void;
}

/**
 * Compact one-line indicator above the composer showing how many subagents are
 * actively running (or need input) right now, plus one-tap target pills for
 * live subagents so you can steer a specific subagent directly from the main
 * composer (Tern `omp.composer.to` ergonomics) without opening the Agents tab.
 *
 * Subscribes to its own store slices so agent roster updates never re-render
 * the transcript or ChatScreen.
 */
export const ActiveAgentsPill = memo(function ActiveAgentsPill({
  store,
  sessionPath,
  onOpenAgents,
  targetAgent = null,
  onSelectTargetAgent,
}: ActiveAgentsPillProps): JSX.Element | null {
  const { working: running, needsYou } = useRunningAgents(store, sessionPath);
  const liveAgents = useStoreValue(store, (s) => s.liveAgents);
  const steerable = useMemo<ComposerSubagentTarget[]>(() => {
    if (!onSelectTargetAgent) return [];
    return desktopAgentsFromSnapshot(liveAgents)
      .filter((agent) => agent.status === "running")
      .slice(0, 4)
      .map((agent) => ({
        id: agent.id,
        name: agent.displayName || agent.id,
      }));
  }, [liveAgents, onSelectTargetAgent]);

  if (running === 0 && needsYou === 0 && !targetAgent) return null;

  const runningLabel = runningAgentsText(running);
  const needsLabel = needsYou > 0 ? `${needsYou} ${needsYou === 1 ? "agent needs" : "agents need"} you` : null;
  const urgentOnly = running === 0 && needsYou > 0;
  const label = urgentOnly ? needsLabel! : runningLabel ?? "Agents";
  const ariaLabel = needsYou > 0 && running > 0
    ? `${runningLabel}, ${needsYou} waiting for input. Open agents`
    : `${label}. Open agents`;

  return (
    <div className="no-scrollbar mx-3 mb-1.5 flex shrink-0 items-center gap-1.5 overflow-x-auto">
      {running > 0 || needsYou > 0 ? (
        <button
          type="button"
          role="status"
          data-testid="active-agents"
          data-state={urgentOnly ? "needs-you" : "running"}
          aria-label={ariaLabel}
          onClick={onOpenAgents}
          className={cn(
            "pressable relative inline-flex min-h-9 shrink-0 items-center gap-2 rounded-full border pl-3 pr-2.5 text-meta font-medium outline-none transition-colors after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring",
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
          <span className="max-w-[11rem] truncate tabular-nums">{label}</span>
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
      ) : null}

      {onSelectTargetAgent && steerable.map((agent) => {
        const selected = targetAgent?.id === agent.id;
        return (
          <button
            key={agent.id}
            type="button"
            data-testid="composer-agent-target"
            aria-pressed={selected}
            aria-label={selected ? `Stop steering ${agent.name}` : `Steer ${agent.name} from composer`}
            onClick={() => {
              haptic("selection");
              onSelectTargetAgent(selected ? null : agent);
            }}
            className={cn(
              "pressable inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full border px-2.5 text-meta font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-primary/40 bg-primary/15 text-primary-text"
                : "border-hairline bg-surface-1 text-muted-foreground active:bg-surface-2",
            )}
          >
            <span className="max-w-[8rem] truncate">@{agent.name}</span>
            {selected ? <XIcon aria-hidden className="size-3.5 shrink-0" /> : null}
          </button>
        );
      })}
    </div>
  );
});
