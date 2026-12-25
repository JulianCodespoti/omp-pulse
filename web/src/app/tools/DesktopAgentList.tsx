import { ListTreeIcon, SquareIcon } from "lucide-react";
import { Fragment, useMemo, useState, type JSX } from "react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/app/ui/Chip";
import { SearchField } from "@/app/ui/SearchField";

import { Row, RowGroup } from "@/app/ui/Row";
import { humanizeAgentName } from "@/domain/agents-from-transcript";
import type { DesktopAgent } from "@/domain/desktop-agents";

import {
  AGENT_ROW,
  AGENT_STATE_LABEL,
  AgentTile,
  AgentTitle,
  AgentTrailing,
  agentDisplayName,
  agentRing,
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
  /** Stop a running subagent on the computer. */
  onStop?: (agent: DesktopAgent) => void;
  /** Disable stop actions while a stop request is in flight. */
  stopPending?: boolean;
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

function rosterRows(agents: readonly DesktopAgent[], grouped: boolean) {
  const ordered = runningAgentsFirst(agents, agent => desktopAgentState(agent.status), agent => agent.lastActivity ?? agent.createdAt);
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const children = new Map<string, typeof ordered>();
  const roots: typeof ordered = [];
  for (const row of ordered) {
    const parent = row.agent.parentId;
    if (!parent || !byId.has(parent) || parent === row.agent.id) roots.push(row);
    else {
      const siblings = children.get(parent);
      if (siblings) siblings.push(row);
      else children.set(parent, [row]);
    }
  }
  const rows: { row: typeof ordered[number]; depth: number; parent?: string }[] = [];
  const tree = grouped && children.size > 0;
  const seen = new Set<string>();
  // A snapshot can contain a missing parent or even a cycle. Show every worker
  // once, and keep the remaining controls usable regardless of nesting depth.
  function visit(first: typeof ordered[number]) {
    const stack = [{ row: first, depth: 0 }];
    while (stack.length) {
      const { row, depth } = stack.pop()!;
      const { id, parentId } = row.agent;
      if (seen.has(id)) continue;
      seen.add(id);
      const parent = parentId && id !== parentId ? byId.get(parentId) : undefined;
      rows.push({ row, depth, parent: parent?.displayName ?? parent?.id });
      const items = tree ? children.get(id) : undefined;
      if (items) for (let i = items.length - 1; i >= 0; i--) stack.push({ row: items[i], depth: depth + 1 });
    }
  }
  if (tree) for (const row of roots) visit(row);
  for (const row of ordered) if (!seen.has(row.agent.id)) visit(row);
  return { rows, hasChildren: children.size > 0 };
}

/**
 * The computer's roster; each row opens that agent's conversation. Running
 * agents lead, in the one RowGroup, so an agent that goes idle updates its row
 * in place without remounting DOM or dropping focus.
 */
export function DesktopAgentList({
  agents,
  selectedId,
  onOpen,
  hints,
  now = Date.now(),
  onStop,
  stopPending = false,
}: DesktopAgentListProps): JSX.Element {
  const [grouped, setGrouped] = useState(false);
  const [search, setSearch] = useState("");
  const { rows, hasChildren } = useMemo(() => rosterRows(agents, grouped), [agents, grouped]);
  const needle = search.trim().toLowerCase();
  const visible = needle ? rows.filter(({ row: { agent, state }, parent }) => {
    const hint = hintFor(agent, hints);
    const title = humanizeAgentName(agentDisplayName(agent.displayName ?? agent.id));
    return [agent.id, agent.displayName, title, parent, hint?.agentType, hint?.intent, AGENT_STATE_LABEL[state]]
      .some(value => value?.toLowerCase().includes(needle));
  }) : rows;
  return (
    <>
      {(agents.length > 1 || search) && <div className="mb-2 flex min-w-0 items-center gap-3">
        <SearchField value={search} onChange={setSearch} placeholder="Search" testId="agent-search" className="min-w-0 flex-1" />
        {hasChildren && <Chip size="md" selected={grouped} leading={<ListTreeIcon aria-hidden />} aria-label="Group by parent" onClick={() => setGrouped(!grouped)}>By parent</Chip>}
      </div>}
      {!visible.length && <p role="status" className="py-4 text-center text-note text-tertiary">No results</p>}
      <RowGroup plain aria-label="Agents on your computer">
        {visible.map(({ row: { agent, state }, depth, parent }) => {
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
              : undefined);
          const indent = needle ? 0 : Math.min(depth, 3);
          return (
            // The row stays one element from running to idle, and so keeps focus.
            <Fragment key={JSON.stringify([agent.id, agent.createdAt])}>
              <Row
                className={AGENT_ROW}
                data-ring={ring}
                style={indent ? { paddingInlineStart: `${1 + indent}rem` } : undefined}
                data-desktop-agent={agent.id}
                aria-label={`Open ${name} chat, ${label}${parent ? ", under " + parent : ""}`}
                selected={selectedId === agent.id}
                onClick={(event) => onOpen(agent, event.currentTarget)}
                leading={<AgentTile kind={hint?.agentType ?? name} state={state} />}
                title={<AgentTitle name={name} role={hint?.agentType} />}
                subtitle={parent ? [parent, subtitle].filter(Boolean).join(" · ") : subtitle}
                trailing={<AgentTrailing state={state} time={time} detail={detail} />}
                chevron
              />
              {running && onStop ? (
                // Under the name: past the tile and the gap beside it.
                <div className="pb-3 pr-4" style={{ paddingInlineStart: `${4.125 + indent}rem` }}>
                  <Button
                    type="button"
                    size="sm"
                    aria-label="Stop agent"
                    disabled={stopPending}
                    data-testid={`desktop-agent-stop-${agent.id}`}
                    onClick={() => onStop(agent)}
                  >
                    <SquareIcon aria-hidden />
                    Stop
                  </Button>
                </div>
              ) : null}
            </Fragment>
          );
        })}
      </RowGroup>
    </>
  );
}
