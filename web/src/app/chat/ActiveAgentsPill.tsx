import { BotIcon, ChevronDownIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { memo, useMemo, useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { desktopAgentsFromSnapshot } from "../../domain/desktop-agents";
import { haptic } from "../../platform/haptic";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { runningAgentsText } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { useRunningAgents } from "./session-tracking";
import { EmptyState } from "../ui/EmptyState";
import { Row, RowGroup } from "../ui/Row";
import { BottomSheet } from "../ui/Sheet";
import { StatusDot, StatusRing } from "../ui/Status";

export interface ComposerSubagentTarget {
  id: string;
  name: string;
  createdAt: number;
}

export interface ActiveAgentsPillProps {
  store: OmpStoreApi;
  sessionPath: string | null;
  onOpenAgents: () => void;
  /** Currently targeted subagent in the main composer, or null for the main agent. */
  targetAgent?: ComposerSubagentTarget | null;
  onSelectTargetAgent?: (agent: ComposerSubagentTarget | null) => void;
}

// A changing roster must not turn the reply target into a horizontally
// scrolling strip of names. One recipient stays one tap away. With several,
// the sheet has room to distinguish even workers with the same display name.
export const ActiveAgentsPill = memo(function ActiveAgentsPill({
  store,
  sessionPath,
  onOpenAgents,
  targetAgent = null,
  onSelectTargetAgent,
}: ActiveAgentsPillProps): JSX.Element | null {
  const { working: running, needsYou } = useRunningAgents(store, sessionPath);
  const liveAgents = useStoreValue(store, (s) => s.liveAgents);
  const [choosing, setChoosing] = useState(false);
  const steerable = useMemo<ComposerSubagentTarget[]>(() => {
    if (targetAgent || !onSelectTargetAgent) return [];
    const targets: ComposerSubagentTarget[] = [];
    for (const agent of desktopAgentsFromSnapshot(liveAgents)) {
      if (agent.status !== "running" || agent.createdAt === undefined || agent.hasSessionFile === false) continue;
      targets.push({ id: agent.id, name: agent.displayName || agent.id, createdAt: agent.createdAt });
    }
    return targets;
  }, [liveAgents, onSelectTargetAgent, targetAgent]);

  if (!running && !needsYou && !targetAgent && !choosing) return null;
  const runningLabel = runningAgentsText(running);
  const label = needsYou ? `${needsYou} ${needsYou === 1 ? "agent needs" : "agents need"} you` : runningLabel;
  const single = steerable.length === 1 ? steerable[0] : null;
  const choose = (agent: ComposerSubagentTarget | null) => {
    haptic("selection");
    setChoosing(false);
    onSelectTargetAgent?.(agent);
  };

  return (
    <div className="mx-4 flex min-h-11 shrink-0 items-center justify-between gap-2">
      {label ? (
        <button
          type="button"
          data-testid="active-agents"
          data-state={needsYou ? "needs-you" : "running"}
          aria-label={`${needsYou && runningLabel ? `${runningLabel}, ` : ""}${label}. Open agents`}
          onClick={onOpenAgents}
          className={cn("flex min-h-11 min-w-0 items-center gap-1.5 rounded-lg text-meta outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring", needsYou ? "text-foreground" : "text-muted-foreground")}
        >
          {needsYou ? <StatusDot tone="warning" size={8} /> : <StatusRing />}
          <span className="truncate tabular-nums">{label}</span>
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
        </button>
      ) : null}
      {targetAgent || steerable.length ? (
        <Button
          type="button"
          size="sm"
          data-testid="composer-agent-target"
          aria-haspopup={targetAgent || single ? undefined : "dialog"}
          aria-label={targetAgent ? `Close reply to ${targetAgent.name}` : single ? `Message ${single.name} from composer` : "Message an agent"}
          onClick={() => {
            if (targetAgent) choose(null);
            else if (single) choose(single);
            else setChoosing(true);
          }}
          className={cn("ml-auto min-w-11 shrink", label && "max-w-[50%]")}
        >
          <span className="min-w-0 truncate">{targetAgent ? `To @${targetAgent.name}` : single ? `@${single.name}` : "Message"}</span>
          {targetAgent ? <XIcon aria-hidden strokeWidth={1.75} /> : !single ? <ChevronDownIcon aria-hidden className="size-3.5 text-tertiary" /> : null}
        </Button>
      ) : null}
      {choosing || steerable.length > 1 ? (
        <BottomSheet open={choosing} onOpenChange={setChoosing} title="Message an agent" testId="agent-recipient-sheet">
          {steerable.length ? (
            <RowGroup className="pb-2">
              {steerable.map(agent => (
                <Row
                  key={`${agent.id}:${agent.createdAt}`}
                  leading={<BotIcon aria-hidden />}
                  title={agent.name}
                  subtitle={agent.name !== agent.id ? agent.id : undefined}
                  onClick={() => choose(agent)}
                  testId="agent-recipient"
                />
              ))}
            </RowGroup>
          ) : <EmptyState icon={<BotIcon />} title="No agents running" />}
        </BottomSheet>
      ) : null}
    </div>
  );
});
