import type { JSX } from "react";

import { Row, RowGroup } from "@/app/ui/Row";
import type { DesktopAgent } from "@/domain/desktop-agents";

import {
  AGENT_STATE_LABEL,
  AgentTile,
  AgentTitle,
  AgentTrailing,
  agentRing,
  agentRowClass,
  desktopAgentState,
  runningAgentsFirst,
} from "./agent-status";
import { formatAgo, formatDuration } from "./format";

export type AgentHint = {
  intent?: string;
  agentType?: string;
};

type DesktopAgentListProps = {
  agents: readonly DesktopAgent[];
  selectedId: string | null;
  onOpen: (agent: DesktopAgent, trigger: HTMLButtonElement) => void;
  /** Optional task/role hints derived from the parent transcript, keyed by agent id or name. */
  hints?: ReadonlyMap<string, AgentHint>;
  /** Current clock (epoch ms) so running agents show a live ticking elapsed duration. */
  now?: number;
};

function hintFor(agent: DesktopAgent, hints?: ReadonlyMap<string, AgentHint>): AgentHint | undefined {
  if (!hints || hints.size === 0) return undefined;
  return (
    hints.get(agent.id) ??
    (agent.displayName ? hints.get(agent.displayName) : undefined)
  );
}

function desktopTiming(
  agent: DesktopAgent,
  running: boolean,
  now: number,
): { time?: string; detail?: string } {
  if (running) {
    if (agent.createdAt !== undefined && now >= agent.createdAt) {
      const elapsed = formatDuration(now - agent.createdAt);
      const quiet =
        agent.lastActivity !== undefined && now - agent.lastActivity >= 20_000
          ? `active ${formatAgo(agent.lastActivity, now)}`
          : undefined;
      return { time: elapsed, detail: quiet };
    }
    if (agent.createdAt !== undefined && agent.lastActivity !== undefined && agent.lastActivity >= agent.createdAt) {
      return { time: formatDuration(agent.lastActivity - agent.createdAt) };
    }
    return agent.createdAt !== undefined ? { time: formatAgo(agent.createdAt, now) } : {};
  }
  const runTime =
    agent.createdAt !== undefined && agent.lastActivity !== undefined && agent.lastActivity >= agent.createdAt
      ? formatDuration(agent.lastActivity - agent.createdAt)
      : undefined;
  const age = agent.lastActivity !== undefined
    ? formatAgo(agent.lastActivity, now)
    : agent.createdAt !== undefined
      ? formatAgo(agent.createdAt, now)
      : undefined;
  if (runTime && age && age !== "now") return { time: runTime, detail: age };
  return { time: runTime ?? age };
}

/**
 * The computer's roster; each row opens that agent's conversation. Running
 * agents lead in framed, live-timed cards inside one stable RowGroup so a
 * running->idle transition updates the row in place without remounting DOM or
 * dropping focus.
 */
export function DesktopAgentList({
  agents,
  selectedId,
  onOpen,
  hints,
  now = Date.now(),
}: DesktopAgentListProps): JSX.Element {
  return (
    <RowGroup aria-label="Agents on your computer">
      {runningAgentsFirst(
        agents,
        (agent) => desktopAgentState(agent.status),
        (agent) => agent.lastActivity ?? agent.createdAt,
      ).map(({ agent, state }) => {
        const name = agent.displayName ?? agent.id;
        const label = AGENT_STATE_LABEL[state];
        const ring = agentRing(state);
        const hint = hintFor(agent, hints);
        const running = state === "working";
        const { time, detail } = desktopTiming(agent, running, now);
        const subtitle =
          hint?.intent ||
          (agent.hasSessionFile === false
            ? "No transcript"
            : running
              ? "Working on your computer"
              : undefined);
        return (
          <Row
            key={agent.id}
            data-desktop-agent={agent.id}
            data-ring={ring}
            className={agentRowClass(state)}
            aria-label={`Open ${name} conversation, ${label}`}
            selected={selectedId === agent.id}
            onClick={(event) => onOpen(agent, event.currentTarget)}
            leading={<AgentTile kind={hint?.agentType ?? name} state={state} />}
            leadingSize="tile"
            title={<AgentTitle name={name} role={hint?.agentType} />}
            subtitle={subtitle}
            trailing={<AgentTrailing state={state} time={time} detail={detail} />}
            chevron
          />
        );
      })}
    </RowGroup>
  );
}
