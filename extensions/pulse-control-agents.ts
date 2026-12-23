// This omp's subagents: the roster a phone sees, and talking to or stopping one.
import type { AgentEntry, AgentRegistryLike, BridgeState } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, type ControlRequest, jsonResponse } from "./pulse-control-request.ts";
import { ownerHost } from "./pulse-control-session.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";

const MAX_AGENT_TEXT_BYTES = 64 * 1024;
/** A roster is a phone list, not an archive: past this the rest stay local. */
const MAX_ROSTER_AGENTS = 256;
/** Registry changes arrive in bursts (spawn, status, activity); one frame each burst. */
const ROSTER_DEBOUNCE_MS = 250;

export function agentRegistry(state: BridgeState): AgentRegistryLike | undefined {
  try {
    return ownerHost(state)?.AgentRegistry?.global?.();
  } catch {
    return undefined;
  }
}

/**
 * This omp's subagents, in the row shape omp's own Collab host publishes
 * (`displayName`, `status`, `createdAt`, ...), plus `sessionFile`, which the
 * daemon keeps for transcript reads and never forwards to a phone.
 */
export function agentRoster(state: BridgeState): Record<string, unknown>[] {
  let entries: AgentEntry[];
  try {
    entries = agentRegistry(state)?.list?.() ?? [];
  } catch {
    return [];
  }
  const rows: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (entry.kind !== "sub" || typeof entry.id !== "string") continue;
    const sessionFile = typeof entry.sessionFile === "string" && entry.sessionFile !== "" ? entry.sessionFile : undefined;
    rows.push({
      id: entry.id,
      displayName: entry.displayName,
      kind: "sub",
      parentId: entry.parentId,
      status: entry.status,
      hasSessionFile: sessionFile !== undefined,
      createdAt: entry.createdAt,
      lastActivity: entry.lastActivity,
      ...(sessionFile ? { sessionFile } : {}),
    });
    if (rows.length >= MAX_ROSTER_AGENTS) break;
  }
  return rows;
}

export function scheduleRoster(state: BridgeState): void {
  if (state.rosterTimer !== undefined) return;
  state.rosterTimer = setTimeout(() => {
    state.rosterTimer = undefined;
    if (!state.closed) broadcastEvent(state, { type: "live_agents", agents: agentRoster(state) });
  }, ROSTER_DEBOUNCE_MS);
}

/**
 * A phone talking to a subagent: `chat` steers a message into a live agent,
 * `kill` stops a running one. omp's extension API reaches the registry but
 * not its agent lifecycle manager, so a parked agent cannot be revived from
 * here (omp's Collab host could): that is refused, never faked.
 */
export async function agentCommand(state: BridgeState, params: Record<string, unknown>): Promise<ControlReply> {
  const { cmd, agentId } = params;
  if ((cmd !== "chat" && cmd !== "kill") || typeof agentId !== "string" || agentId === "") {
    throw new BridgeError("agent commands are chat or kill, naming an agent", { code: "invalid_request" });
  }
  const entry = agentRegistry(state)?.get?.(agentId);
  if (!entry || entry.kind !== "sub") {
    throw new BridgeError("that agent is not part of this omp", { status: 404, code: "agent_missing" });
  }
  const session = entry.session ?? undefined;
  if (cmd === "chat") {
    const text = typeof params.text === "string" ? params.text.trim() : "";
    if (!text || Buffer.byteLength(text, "utf8") > MAX_AGENT_TEXT_BYTES) {
      throw new BridgeError("a message of at most 64 KiB is required", { code: "invalid_request" });
    }
    const prompt = session?.prompt;
    if (!session || typeof prompt !== "function") {
      throw new BridgeError("This agent is parked; continue it on the computer.", { status: 409, code: "agent_parked" });
    }
    // The reply confirms the message reached the agent, not the end of its
    // turn, which can outlast any request. A later failure is shown where
    // the agent runs.
    void Promise.resolve()
      .then(() => prompt.call(session, text, { streamingBehavior: "steer" }))
      .catch((error: unknown) => {
        try {
          state.context?.ui?.notify?.(`omp-pulse: agent ${agentId}: ${error instanceof Error ? error.message : String(error)}`, "warning");
        } catch {
          // The notice is a courtesy; the terminal may have no UI to show it.
        }
      });
    return jsonResponse({ ok: true, data: { delivered: true } });
  }
  const abort = session?.abort;
  if (entry.status !== "running" || !session || typeof abort !== "function") {
    throw new BridgeError("That agent is not running.", { status: 409, code: "agent_not_running" });
  }
  await abort.call(session, { reason: "Stopped from the phone" });
  return jsonResponse({ ok: true, data: { stopped: true } });
}

export function steerSubagent(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const subagentId = typeof request.params.subagentId === "string" ? request.params.subagentId : "";
  const message = typeof request.params.message === "string" ? request.params.message : "";
  return agentCommand(state, { cmd: "chat", agentId: subagentId, text: message });
}

export function cancelSubagent(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const subagentId = typeof request.params.subagentId === "string" ? request.params.subagentId : "";
  return agentCommand(state, { cmd: "kill", agentId: subagentId });
}
