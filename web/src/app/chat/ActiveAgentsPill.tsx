import { ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, XIcon } from "lucide-react";
import { memo, useMemo, useState, type JSX } from "react";

import { cn } from "@/lib/utils";
import { desktopAgentsFromSnapshot } from "../../domain/desktop-agents";
import { haptic } from "../../platform/haptic";
import type { OmpStoreApi } from "../../runtime/omp-store";
import { runningAgentsText } from "../session-format";
import { useStoreValue } from "../store-hooks";
import { useRunningAgents } from "./session-tracking";
import { BottomSheet } from "../ui/Sheet";
import { StatusRing } from "../ui/Status";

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
  const action = "flex min-h-11 min-w-0 items-center gap-1.5 rounded-lg text-meta outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring";
  const choose = (agent: ComposerSubagentTarget | null) => {
    haptic("selection");
    setChoosing(false);
    onSelectTargetAgent?.(agent);
  };

  return (
    <div className="mx-4 flex shrink-0 items-center justify-between gap-2">
      {label ? (
        <button
          type="button"
          data-testid="active-agents"
          data-state={needsYou ? "needs-you" : "running"}
          aria-label={`${needsYou && runningLabel ? `${runningLabel}, ` : ""}${label}. Open agents`}
          onClick={onOpenAgents}
          className={cn(action, needsYou ? "text-warning" : "text-muted-foreground")}
        >
          {needsYou ? <CircleAlertIcon aria-hidden className="size-4 shrink-0" /> : <StatusRing />}
          <span className="truncate tabular-nums">{label}</span>
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
        </button>
      ) : null}
      {targetAgent || steerable.length ? (
        <button
          type="button"
          data-testid="composer-agent-target"
          aria-haspopup={targetAgent || single ? undefined : "dialog"}
          aria-label={targetAgent ? `Close reply to ${targetAgent.name}` : single ? `Message ${single.name} from composer` : "Message an agent"}
          onClick={() => {
            if (targetAgent) choose(null);
            else if (single) choose(single);
            else setChoosing(true);
          }}
          className={cn(action, "ml-auto min-w-11 font-medium text-primary-text", label && "max-w-[46%]")}
        >
          <span className="truncate">{targetAgent ? `To @${targetAgent.name}` : single ? `@${single.name}` : "Message"}</span>
          {targetAgent ? <XIcon aria-hidden className="size-4 shrink-0" /> : !single ? <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" /> : null}
        </button>
      ) : null}
      {choosing || steerable.length > 1 ? (
        <BottomSheet open={choosing} onOpenChange={setChoosing} title="Message an agent" testId="agent-recipient-sheet">
          {steerable.length ? steerable.map(agent => (
            <button
              key={`${agent.id}:${agent.createdAt}`}
              type="button"
              data-testid="agent-recipient"
              onClick={() => choose(agent)}
              className="flex min-h-12 w-full flex-col justify-center gap-0.5 rounded-lg py-2.5 text-left text-ui [overflow-wrap:anywhere] active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>{agent.name}</span>
              {agent.name !== agent.id ? <span className="text-meta text-muted-foreground">{agent.id}</span> : null}
            </button>
          )) : <p className="py-3 text-ui text-muted-foreground">No running agents to message.</p>}
        </BottomSheet>
      ) : null}
    </div>
  );
});
