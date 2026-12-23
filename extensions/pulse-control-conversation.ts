// The conversation itself: reading it, naming, exporting and closing it, moving in its tree, shell runs.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { modelSpeedState } from "./pulse-model-speed.ts";
import type { BridgeState } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, type ControlRequest, jsonResponse } from "./pulse-control-request.ts";
import { assertBoundSession, currentState, linkedOwnerSession, ownerSession } from "./pulse-control-session.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";
import { pendingPlanReview } from "./pulse-control-plan-review.ts";

export async function readState(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const api = await state.loadSpeed();
  const bound = assertBoundSession(state, request.sessionPath);
  const modelSpeed = modelSpeedState(linkedOwnerSession(state), bound.model, api);
  return jsonResponse({ ok: true, data: { ...currentState(state), modelSpeed } });
}

export async function readSessionStats(state: BridgeState): Promise<ControlReply> {
  const session = ownerSession(state);
  if (typeof session.getSessionStats !== "function") {
    throw new BridgeError("Session stats are unavailable in this omp version.", { code: "unsupported_owner_api" });
  }
  await session.hydratePersistedSubagents?.().catch(() => undefined);
  return jsonResponse({ ok: true, data: session.getSessionStats() });
}

export function readLastAssistantText(state: BridgeState): ControlReply {
  const session = ownerSession(state);
  const text = typeof session.getLastAssistantText === "function" ? (session.getLastAssistantText() ?? null) : null;
  return jsonResponse({ ok: true, data: { text } });
}

export function readMessages(state: BridgeState, request: ControlRequest): ControlReply {
  const session = ownerSession(state);
  const messages = Array.isArray(session.messages) ? session.messages : [];
  if (request.method === "get_messages") {
    return jsonResponse({ ok: true, data: { messages } });
  }
  const limit = typeof request.params.limit === "number" && request.params.limit > 0
    ? Math.min(Math.trunc(request.params.limit), 200)
    : 50;
  const offset = typeof request.params.offset === "number" && request.params.offset >= 0
    ? Math.trunc(request.params.offset)
    : Math.max(0, messages.length - limit);
  return jsonResponse({
    ok: true,
    data: { messages: messages.slice(offset, offset + limit), total: messages.length, offset },
  });
}

export async function exportHtml(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const session = ownerSession(state);
  const outputPath = typeof request.params.outputPath === "string" ? request.params.outputPath : "";
  if (!outputPath) throw new BridgeError("outputPath required");
  if (typeof session.exportToHtml !== "function") {
    throw new BridgeError("HTML export is unavailable in this omp version.", { code: "unsupported_owner_api" });
  }
  const path = await session.exportToHtml(outputPath);
  return jsonResponse({ ok: true, data: { path } });
}

// Renaming writes a title entry through omp's own session API, the same
// call `/rename` makes on the laptop; it is safe mid-turn, like a prompt.
export async function setSessionName(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const name = typeof request.params.name === "string" ? request.params.name.trim() : "";
  if (!name || name.length > 200) {
    throw new BridgeError("session name must be 1-200 characters", {
      status: 400,
      code: "invalid_name",
    });
  }
  await state.api.setSessionName(name);
  return jsonResponse({ ok: true, data: { name: state.api.getSessionName() ?? name } });
}

export function closeIfIdle(state: BridgeState, context: ExtensionContext, request: ControlRequest): ControlReply {
  // An open dialog is someone mid-answer at the laptop (a /model picker is
  // open while idle), or a turn waiting on input: neither is closable.
  const busy = (session: ExtensionContext) =>
    state.runState !== "idle" || state.promptAdmitting > 0 || !session.isIdle() || session.hasPendingMessages() ||
    state.dialogs.size > 0 || pendingPlanReview(session) !== undefined;
  if (busy(context)) {
    return jsonResponse({
      ok: false,
      code: "turn_running",
      error: "A reply is running or waiting for input. Nothing was closed.",
    });
  }
  // The control queue serializes this check against phone prompts. Refuse
  // future bridge calls before asking omp to exit at its next idle boundary.
  state.closed = true;
  setTimeout(() => {
    try {
      const current = assertBoundSession(state, request.sessionPath);
      if (busy(current)) {
        state.closed = false;
        return;
      }
      current.shutdown();
    } catch {
      state.closed = false;
    }
  }, 0);
  return jsonResponse({ ok: true, data: { shutdownRequested: true } });
}

export async function executeBash(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const command = typeof request.params.command === "string" ? request.params.command : "";
  if (!command.trim()) {
    throw new BridgeError("Type a command to run.", { status: 400, code: "bad_request" });
  }
  const session = ownerSession(state);
  if (typeof session.executeBash !== "function") {
    throw new BridgeError("This omp version cannot run shell commands over the desktop link.", {
      status: 501,
      code: "unsupported_owner_api",
    });
  }
  const excludeFromContext = request.params.excludeFromContext === true;
  const runId = typeof request.params.runId === "string" ? request.params.runId : "";
  let pending = "";
  let timer: Timer | undefined;
  const flushChunk = () => {
    timer = undefined;
    if (!pending || !runId) return;
    const text = pending;
    pending = "";
    broadcastEvent(state, { type: "bash_output", id: runId, text });
  };
  const onChunk = runId
    ? (chunk: string) => {
      if (!chunk) return;
      pending += chunk;
      if (pending.length > 64 * 1024) pending = pending.slice(pending.length - 64 * 1024);
      if (!timer) timer = setTimeout(flushChunk, 100);
    }
    : undefined;
  try {
    const result = await session.executeBash(command, onChunk, { excludeFromContext, useUserShell: true });
    return jsonResponse({ ok: true, result });
  } finally {
    if (timer) clearTimeout(timer);
    pending = "";
  }
}

export function abortBash(state: BridgeState): ControlReply {
  const session = ownerSession(state);
  if (typeof session.abortBash !== "function") {
    throw new BridgeError("This omp version cannot abort shell commands over the desktop link.", {
      status: 501,
      code: "unsupported_owner_api",
    });
  }
  session.abortBash();
  return jsonResponse({ ok: true, data: { aborted: true } });
}

export async function labelTreeEntry(context: ExtensionContext, request: ControlRequest): Promise<ControlReply> {
  const entryId = typeof request.params.entryId === "string" ? request.params.entryId : "";
  const raw = typeof request.params.label === "string" ? request.params.label.trim() : "";
  const sm = context.sessionManager as unknown as {
    getEntry?: (id: string) => unknown;
    appendLabelChange?: (id: string, label: string | undefined) => void;
    flush?: () => Promise<void>;
  };
  if (typeof sm?.appendLabelChange !== "function") {
    throw new BridgeError("This omp version cannot label messages over the desktop link.", {
      status: 501,
      code: "unsupported_owner_api",
    });
  }
  if (!entryId || !sm.getEntry?.(entryId)) {
    throw new BridgeError("That message is no longer in this conversation.", { status: 404, code: "not_found" });
  }
  sm.appendLabelChange(entryId, raw || undefined);
  await sm.flush?.();
  return jsonResponse({ ok: true, data: { label: raw || null } });
}

export async function clearContext(state: BridgeState): Promise<ControlReply> {
  const session = ownerSession(state);
  if (typeof session.resetSessionContext !== "function") {
    throw new BridgeError("This desktop omp cannot clear context over the desktop link.", {
      status: 501, code: "unsupported_owner_api",
    });
  }
  if (session.isCompacting && typeof session.abortCompaction === "function") {
    session.abortCompaction();
    for (let i = 0; i < 100 && session.isCompacting; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  const cleared = await session.resetSessionContext();
  if (!cleared) {
    throw new BridgeError("Could not clear context while the conversation is busy.", {
      status: 409, code: "session_busy",
    });
  }
  return jsonResponse({ ok: true, data: { cleared: true } });
}

export async function goToTreeEntry(state: BridgeState, context: ExtensionContext, request: ControlRequest): Promise<ControlReply> {
  const entryId = typeof request.params.entryId === "string" ? request.params.entryId : "";
  const summarize = request.params.summarize === true;
  const customInstructions = typeof request.params.customInstructions === "string"
    ? request.params.customInstructions
    : undefined;
  const session = ownerSession(state);
  const sm = context.sessionManager as unknown as {
    getEntry?: (id: string) => unknown;
    appendCustomEntry?: (type: string, data: Record<string, unknown>) => void;
    flush?: () => Promise<void>;
  };
  if (typeof session.navigateTree !== "function" || typeof sm?.appendCustomEntry !== "function") {
    throw new BridgeError("This omp version cannot navigate the conversation tree over the desktop link.", {
      status: 501,
      code: "unsupported_owner_api",
    });
  }
  if (!entryId || !sm.getEntry?.(entryId)) {
    throw new BridgeError("That message is no longer in this conversation.", { status: 404, code: "not_found" });
  }
  const result = await session.navigateTree(entryId, {
    summarize,
    ...(customInstructions !== undefined ? { customInstructions } : {}),
    requireIdle: true,
  });
  if (result?.cancelled || result?.aborted) {
    return jsonResponse({ ok: true, data: { cancelled: true, ...(result.aborted ? { aborted: true } : {}) } });
  }
  sm.appendCustomEntry("omp-pulse-goto", { targetId: entryId });
  await sm.flush?.();
  return jsonResponse({
    ok: true,
    data: { cancelled: false, ...(result?.editorText ? { editorText: result.editorText } : {}) },
  });
}
