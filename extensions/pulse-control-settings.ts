// Session settings a phone can change, spending limits and todos.
import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { type BridgeState, MAX_METADATA_BYTES, type TodoPhase } from "./pulse-control-types.ts";
import {
  BridgeError,
  type ControlReply,
  type ControlRequest,
  isRecord,
  jsonResponse,
} from "./pulse-control-request.ts";
import { assertBoundSession, assertIdle, linkedOwnerSession, ownerSession } from "./pulse-control-session.ts";
import { sendFrame } from "./pulse-control-stream.ts";

function parseTodoPhases(value: unknown): TodoPhase[] {
  if (!Array.isArray(value)) throw new BridgeError("phases must be a list of todo phases");
  return value.map((phase: unknown) => {
    if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) {
      throw new BridgeError("a todo phase must have a name and a list of tasks");
    }
    return {
      name: phase.name,
      tasks: phase.tasks.map((task: unknown) => {
        if (!isRecord(task) || typeof task.content !== "string") {
          throw new BridgeError("a todo task must have text");
        }
        const { status, details, notes } = task;
        if (status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "abandoned") {
          throw new BridgeError("a todo task must have a valid status");
        }
        if ((details !== undefined && typeof details !== "string") ||
          (notes !== undefined && (!Array.isArray(notes) || !notes.every((note: unknown) => typeof note === "string")))) {
          throw new BridgeError("invalid todo details or notes");
        }
        return {
          content: task.content,
          status,
          ...(details !== undefined ? { details } : {}),
          ...(notes !== undefined ? { notes } : {}),
        };
      }),
    };
  });
}

export function publishTodos(state: BridgeState, todoPhases: TodoPhase[] | undefined): void {
  const socket = state.socket;
  if (!socket || state.linkedAt === undefined || todoPhases === undefined) return;
  const frame = JSON.stringify({ type: "todo_update", todoPhases });
  // Large tool output remains available in history; it must not exhaust
  // the bounded socket buffer on an otherwise idle link.
  if (Buffer.byteLength(frame, "utf8") <= MAX_METADATA_BYTES) sendFrame(state, socket, frame);
}

export function commitTodos(state: BridgeState, context: ExtensionContext, params: Record<string, unknown>): ControlReply {
  const session = linkedOwnerSession(state);
  if (typeof session?.getTodoPhases !== "function" || typeof session.commitTodoPhases !== "function") {
    throw new BridgeError("This desktop omp cannot edit todos.", { status: 502, code: "unsupported_owner_api" });
  }
  // The TUI's isIdle only describes streaming; a manual compaction can be
  // active without a model loop. Check it before accepting a whole board.
  assertIdle(state, context, session);
  // Compare the raw snapshots and commit in the same JS turn: a stale
  // full-board write must not erase an edit made on the laptop.
  if (params.expectedPhases !== undefined && !isDeepStrictEqual(params.expectedPhases, session.getTodoPhases())) {
    throw new BridgeError("The todo list has changed. Refresh it before editing.", { status: 409, code: "todos_changed" });
  }
  session.commitTodoPhases(parseTodoPhases(params.phases));
  const todoPhases = session.getTodoPhases();
  publishTodos(state, todoPhases);
  return jsonResponse({ ok: true, data: { todoPhases } });
}

function validUsd(value: unknown): value is number | null {
  return value === null || typeof value === "number" && Number.isFinite(value) && value > 0;
}

export async function conversationControls(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const { lookup } = await state.loadHandles();
  assertBoundSession(state, request.sessionPath);
  const session = ownerSession(state);
  const settings = session.settings as unknown as Settings | undefined;
  const warn = lookup("session.warnCost");
  const max = lookup("session.maxCost");
  const spent = session.costGate?.spent;
  const canCap = settings && warn && max && typeof spent === "number" && Number.isFinite(spent) && spent >= 0;
  if (request.method === "set_cost_caps") {
    const { warnCost, maxCost } = request.params;
    if (!validUsd(warnCost) || !validUsd(maxCost) || warnCost !== null && maxCost !== null && warnCost > maxCost)
      throw new BridgeError("Enter positive USD amounts, with Warn at no higher than Stop at, or leave a field blank.");
    if (!canCap) throw new BridgeError("Spending limits aren’t available in this omp version.", { code: "unsupported_owner_api" });
    if (state.capOverrides && (state.capOverrides.path !== request.sessionPath || state.capOverrides.settings !== settings)) {
      state.capOverrides.restore();
      state.capOverrides = undefined;
    }
    const originalWarn = state.capOverrides ? state.capOverrides.warn : warn.provenance(settings) === "runtime" ? warn.get(settings) : undefined;
    const originalMax = state.capOverrides ? state.capOverrides.max : max.provenance(settings) === "runtime" ? max.get(settings) : undefined;
    const baseline = state.capOverrides ?? {
      path: request.sessionPath, settings, warn: originalWarn, max: originalMax,
      restore: () => {
        warn.override(settings, originalWarn);
        max.override(settings, originalMax);
      },
    };
    warn.override(settings, warnCost ?? baseline.warn);
    max.override(settings, maxCost ?? baseline.max);
    state.capOverrides = warnCost !== null || maxCost !== null ? baseline : undefined;
  }
  const target = session.getPrewalkState?.()?.target;
  return jsonResponse({
    ok: true, data: {
      cost: canCap ? { spent, warnCost: warn.get(settings) ?? null, maxCost: max.get(settings) ?? null } : undefined,
      cacheWarming: typeof session.setCacheWarmingMode === "function" && settings
        ? lookup("providers.cacheWarming")?.get(settings)
        : undefined,
      advisor: session.isAdvisorEnabled && session.formatAdvisorStatus
        ? { enabled: session.isAdvisorEnabled(), status: session.formatAdvisorStatus() }
        : undefined,
      prewalk: session.getPrewalkState ? target ? { target: `${target.provider}/${target.id}` } : null : undefined,
    }
  });
}

export function setAutoCompaction(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const enabled = request.params.enabled;
  if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
  if (!session.setAutoCompactionEnabled) throw new BridgeError("This desktop omp does not support automatic compaction control.", { code: "unsupported_owner_api" });
  session.setAutoCompactionEnabled(enabled);
  return jsonResponse({ ok: true, data: { enabled: session.autoCompactionEnabled } });
}

export function setAutoRetry(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const enabled = request.params.enabled;
  if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
  if (typeof session.setAutoRetryEnabled !== "function") {
    throw new BridgeError("This desktop omp does not support automatic retry control.", { code: "unsupported_owner_api" });
  }
  session.setAutoRetryEnabled(enabled);
  return jsonResponse({ ok: true, data: { enabled: session.autoRetryEnabled ?? enabled } });
}

export function abortRetry(state: BridgeState): ControlReply {
  const session = ownerSession(state);
  if (typeof session.abortRetry !== "function") {
    throw new BridgeError("This desktop omp cannot cancel retries.", { code: "unsupported_owner_api" });
  }
  session.abortRetry();
  return jsonResponse({ ok: true, data: {} });
}

export function abortBranchSummary(state: BridgeState): ControlReply {
  const session = ownerSession(state);
  if (typeof session.abortBranchSummary !== "function") {
    throw new BridgeError("This desktop omp cannot cancel branch summaries.", { code: "unsupported_owner_api" });
  }
  session.abortBranchSummary();
  return jsonResponse({ ok: true, data: {} });
}

export function setSteeringMode(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const mode = request.params.mode;
  if (mode !== "all" && mode !== "one-at-a-time") throw new BridgeError('mode must be "all" or "one-at-a-time"');
  if (typeof session.setSteeringMode !== "function") {
    throw new BridgeError("This desktop omp does not support changing steering mode.", { code: "unsupported_owner_api" });
  }
  session.setSteeringMode(mode);
  return jsonResponse({ ok: true, data: { mode } });
}

export function setFollowUpMode(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const mode = request.params.mode;
  if (mode !== "all" && mode !== "one-at-a-time") throw new BridgeError('mode must be "all" or "one-at-a-time"');
  if (typeof session.setFollowUpMode !== "function") {
    throw new BridgeError("This desktop omp does not support changing follow-up mode.", { code: "unsupported_owner_api" });
  }
  session.setFollowUpMode(mode);
  return jsonResponse({ ok: true, data: { mode } });
}

export function setInterruptMode(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const mode = request.params.mode;
  if (mode !== "immediate" && mode !== "wait") throw new BridgeError('mode must be "immediate" or "wait"');
  if (typeof session.setInterruptMode !== "function") {
    throw new BridgeError("This desktop omp does not support changing interrupt mode.", { code: "unsupported_owner_api" });
  }
  session.setInterruptMode(mode);
  return jsonResponse({ ok: true, data: { mode } });
}

export function setCacheWarming(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const mode = request.params.mode;
  if (mode !== "off" && mode !== "streaming" && mode !== "idle") throw new BridgeError("Choose Off, Streaming or Idle.");
  if (!session.setCacheWarmingMode) throw new BridgeError("This desktop omp does not support cache warming control.", { code: "unsupported_owner_api" });
  return jsonResponse({ ok: true, data: { mode: session.setCacheWarmingMode(mode) } });
}
