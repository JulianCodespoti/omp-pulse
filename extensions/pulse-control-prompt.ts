// Prompts, Stop, resume and compaction.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type BridgeState, MAX_STRING_BYTES, type SkillPrompt } from "./pulse-control-types.ts";
import { BridgeError, type ControlReply, isRecord, jsonResponse } from "./pulse-control-request.ts";
import {
  actualStateOrUndefined,
  assertBoundSession,
  assertIdle,
  currentSessionPath,
  currentState,
  isStreaming,
  linkedOwnerSession,
  ownerHost,
  ownerSession,
} from "./pulse-control-session.ts";
import { broadcastEvent } from "./pulse-control-stream.ts";

const MAX_PROMPT_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_IMAGES = 8;

function parseCompactParams(params: Record<string, unknown>): string | undefined {
  const raw = params.customInstructions;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new BridgeError("customInstructions must be a string", {
      status: 400,
      code: "invalid_request",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_STRING_BYTES) {
    throw new BridgeError("customInstructions is too large", {
      status: 400,
      code: "invalid_request",
    });
  }
  return trimmed;
}

export async function compactSession(
  state: BridgeState,
  context: ExtensionContext,
  params: Record<string, unknown>,
): Promise<ControlReply> {
  const instructions = parseCompactParams(params);
  const session = linkedOwnerSession(state);
  assertIdle(state, context, session);
  const { mode, shake } = params;
  if (mode !== undefined && mode !== "remote" && mode !== "snapcompact" && mode !== "handoff" && mode !== "soft"
    && mode !== "smolscan" && mode !== "spotlight")
    throw new BridgeError("Unknown compaction style.");
  if (mode === "snapcompact" && instructions) throw new BridgeError("Snapcompact doesn’t accept focus instructions.");
  const explicit = mode !== undefined || shake !== undefined;
  try {
    if (shake !== undefined) {
      if ((shake !== "elide" && shake !== "images" && shake !== "thinking") || mode || instructions)
        throw new BridgeError("Choose what to remove: elide, images or thinking.");
      if (!session?.shake) throw new BridgeError("This desktop omp does not support Shake.", { code: "unsupported_owner_api" });
      const result = await session.shake(shake);
      const changed = result.toolResultsDropped > 0 || result.blocksDropped > 0 ||
        (result.imagesDropped ?? 0) > 0 || (result.thinkingBlocksDropped ?? 0) > 0;
      return jsonResponse({ ok: true, data: changed ? { status: "done" } : { status: "refused", output: "Nothing to shake." } });
    }
    const usageBefore = context.getContextUsage()?.tokens;
    let tokensBefore = usageBefore;
    if (mode && instructions) {
      // The extension API can take focus (string) or mode (options), not
      // both. Use the same underlying owner when supplying both.
      if (!session?.compact) throw new BridgeError("This desktop omp does not support focused compaction styles.", { code: "unsupported_owner_api" });
      tokensBefore = (await session.compact(instructions, { mode })).tokensBefore;
    } else if (instructions) {
      await context.compact(instructions);
    } else {
      await context.compact({ mode, onComplete(result) { tokensBefore = result.tokensBefore; } });
    }
    return jsonResponse({ ok: true, data: { ...(explicit ? { status: "done" } : {}), tokensBefore } });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = error instanceof Error ? error.message : "Couldn’t compact the desktop conversation.";
    if (explicit && /nothing to compact|too small|already compacted|cancel/i.test(message)) {
      return jsonResponse({ ok: true, data: { status: "refused", output: message } });
    }
    throw new BridgeError(message, { status: 400, code: "compact_failed", data: actualStateOrUndefined(state) });
  }
}

/**
 * Normalise a phone prompt into omp's content shape. Images arrive as the
 * daemon forwards them (`{data, mimeType}`; older clients sent `mime`).
 */
function parsePromptParams(params: Record<string, unknown>): {
  text: string;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  deliverAs: "steer" | "followUp" | "interrupt" | undefined;
} {
  const text = typeof params.text === "string" ? params.text : "";
  if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_TEXT_BYTES) {
    throw new BridgeError("prompt text is too large", {
      status: 413,
      code: "request_too_large",
    });
  }
  const rawImages = Array.isArray(params.images) ? params.images : [];
  if (rawImages.length > MAX_PROMPT_IMAGES) {
    throw new BridgeError("too many images", {
      status: 413,
      code: "request_too_large",
    });
  }
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const image of rawImages) {
    if (!isRecord(image) || typeof image.data !== "string" || !image.data) {
      throw new BridgeError("image must carry base64 data", {
        code: "invalid_request",
      });
    }
    const mimeType =
      typeof image.mimeType === "string"
        ? image.mimeType
        : typeof image.mime === "string"
          ? image.mime
          : "image/png";
    images.push({ type: "image", data: image.data, mimeType });
  }
  if (!text && images.length === 0) {
    throw new BridgeError("text or images required", {
      code: "invalid_request",
    });
  }
  const deliverAs =
    params.deliverAs === "steer" || params.deliverAs === "followUp" || params.deliverAs === "interrupt"
      ? params.deliverAs
      : undefined;
  return { text, images, deliverAs };
}

/**
 * Start a turn and return once omp has taken it. AgentSession.prompt resolves
 * after the whole turn; its admission callback is the owner's queue/start
 * boundary, not a reason to await model output. Deferred by one task so
 * immediate validation/auth failures still reject delivery.
 */
export function admitTurn(
  state: BridgeState,
  start: (admission: { onPromptAdmitted: () => void; throwOnDrop: true }) => unknown,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let admitted = false;
  let timer: NodeJS.Timeout | undefined;
  const onPromptAdmitted = () => {
    timer ??= setTimeout(() => { admitted = true; resolve(); }, 0);
  };
  Promise.resolve(start({ onPromptAdmitted, throwOnDrop: true })).then(() => {
    // Local extension/custom commands can finish without starting a turn.
    if (timer === undefined) resolve();
  }, (error) => {
    clearTimeout(timer);
    if (!admitted) reject(error);
    else broadcastEvent(state, {
      type: "notice", level: "error", source: "omp-pulse-control",
      message: `Desktop prompt failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  });
  return promise;
}

/**
 * Deliver a phone prompt through omp's own prompt flow. Idle: starts a turn,
 * exactly as if typed. Streaming: omp queues it as a steer (or the requested
 * follow-up) into the running turn — the phone never needs to wait.
 */
export async function promptSession(
  state: BridgeState,
  context: ExtensionContext,
  params: Record<string, unknown>,
): Promise<ControlReply> {
  let { text, images, deliverAs } = parsePromptParams(params);
  const checked = params.afterLeaf !== undefined || params.deliverAs === "ifUnchanged";
  const check = () => {
    if (checked && (typeof params.afterLeaf !== "string" || !params.afterLeaf || !context.isIdle()
      || isStreaming(state, context) || context.hasPendingMessages() || context.sessionManager.getLeafId?.() !== params.afterLeaf)) {
      throw new BridgeError("This chat changed.", { status: 409, code: "chat_changed" });
    }
  };
  check();
  const streaming = isStreaming(state, context);
  const session = ownerSession(state);
  if (typeof session.prompt !== "function") {
    throw new BridgeError("This omp version cannot process desktop prompts normally; update omp and reload the desktop-control extension.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  try {
    const boundPath = currentSessionPath(context);
    const runner = session.extensionRunner;
    if (runner?.hasHandlers("input")) {
      const result = await runner.emitInput(text, images, "rpc");
      // A handler consumed it (a `fileMention` skip, a local command): omp ran
      // no turn, so the daemon must not wait for one.
      if (result.handled) return jsonResponse({ ok: true, data: { delivery: "local", isStreaming: isStreaming(state, context) } });
      // A native navigation can happen while an async handler runs. Its
      // transformed input must never leak into the newly selected session.
      assertBoundSession(state, boundPath ?? "");
      if (result.text !== undefined) text = result.text;
      if (result.images !== undefined) images = result.images.map((image) => ({ ...image, type: "image" as const }));
    }
    if (!text.trim() && !images.length) {
      return jsonResponse({ ok: true, data: { delivery: "local", isStreaming: streaming } });
    }
    const host = ownerHost(state);
    let custom: Record<string, unknown> | undefined;
    if (session.skillsSettings?.enableSkillCommands) {
      if (typeof host?.parseSkillInvocation !== "function") {
        throw new Error("This omp version cannot resolve skill invocations.");
      }
      const invocation = host.parseSkillInvocation(text);
      const skill = invocation && session.skills?.find((entry) => entry.name === invocation.name);
      if (invocation && skill) {
        if (typeof session.promptCustomMessage !== "function" || typeof host.SKILL_PROMPT_MESSAGE_TYPE !== "string") {
          throw new Error("This omp version cannot process skill prompts.");
        }
        let built: SkillPrompt;
        if (typeof host.loadSkillPrompt === "function" && typeof session.renderUserSkillPrompt === "function") {
          // Rendering authorizes model mentions on the active branch. Like
          // native RPC, check that the request is still bound after file I/O.
          const loaded = await host.loadSkillPrompt(skill, session);
          assertBoundSession(state, boundPath ?? "");
          // omp 19 can still be preparing the user's arguments. Reading the
          // promise as the message sent undefined content to the desktop.
          built = await session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body);
        } else if (typeof session.buildUserSkillPrompt === "function") {
          built = await session.buildUserSkillPrompt(skill, invocation);
        } else if (typeof host.buildSkillPromptMessage === "function") {
          // omp 18.10.4 has no authorization step for skill arguments.
          built = await host.buildSkillPromptMessage(skill, invocation, "user");
        } else {
          throw new Error("This omp version cannot process skill prompts.");
        }
        custom = {
          customType: host.SKILL_PROMPT_MESSAGE_TYPE,
          content: images.length ? [{ type: "text", text: built.message }, ...images] : built.message,
          display: true, details: built.details, attribution: "user",
        };
      }
    }
    assertBoundSession(state, boundPath ?? "");
    check();
    if (!checked && deliverAs === "interrupt" && streaming && typeof session.abort === "function") {
      state.goalController?.controller.stopForHostAbort();
      const reason = ownerHost(state)?.USER_INTERRUPT_LABEL ?? "Interrupted by user";
      await session.abort({ reason, detachTools: true });
      assertBoundSession(state, boundPath ?? "");
    }
    await admitTurn(state, (admission) => {
      const options = {
        ...(!custom && images.length ? { images } : {}),
        ...(!checked ? { streamingBehavior: deliverAs === "followUp" ? "followUp" : "steer" } : {}),
        ...admission,
        onPromptQueued: (messages: Record<string, unknown>[]) => state.queueAccess.queued(params.commandId, messages),
      };
      return custom
        ? session.promptCustomMessage!(custom, { ...options, queueChipText: text })
        : session.prompt!(text, options);
    });
  } catch (error) {
    if (error instanceof BridgeError && error.code === "chat_changed") throw error;
    throw new BridgeError(
      error instanceof Error && error.message
        ? `desktop rejected the prompt: ${error.message}` : "desktop rejected the prompt",
      { status: 502, code: "prompt_rejected" },
    );
  }
  return jsonResponse({
    ok: true,
    data: { delivery: streaming ? (deliverAs ?? "steer") : "prompt", isStreaming: streaming },
  });
}

export async function resumeSession(state: BridgeState, sessionPath: string): Promise<ControlReply> {
  const session = ownerSession(state);
  if (typeof session.resume !== "function") {
    throw new BridgeError("The desktop omp does not support resuming a run.", { code: "unsupported_owner_api" });
  }
  const admitted = Promise.withResolvers<void>();
  const resuming = session.resume({ onAdmitted: admitted.resolve });
  try {
    // Some resumes schedule a continuation directly, without claiming a prompt.
    await Promise.race([resuming, admitted.promise]);
  } catch (error) {
    throw new BridgeError(error instanceof Error ? error.message : "The desktop could not resume the run.", {
      status: 409, code: "resume_failed",
    });
  }
  void resuming.catch((error: unknown) => {
    if (state.boundSessionPath !== sessionPath) return;
    broadcastEvent(state, {
      type: "notice", level: "error", source: "omp-pulse-control",
      message: `Couldn't resume on the desktop: ${error instanceof Error ? error.message : String(error)}`,
    });
  });
  return jsonResponse({ ok: true });
}

export function abortSession(state: BridgeState, context: ExtensionContext): ControlReply {
  state.goalController?.controller.stopForHostAbort();
  context.abort();
  return jsonResponse({ ok: true, data: currentState(state) });
}
